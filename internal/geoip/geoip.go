package geoip

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/oschwald/maxminddb-golang"
	"github.com/robfig/cron/v3"

	"github.com/Resinat/Resin/internal/netutil"
)

// GeoReader abstracts the GeoIP database reader (e.g., maxminddb reader).
// This interface allows different implementations and simplifies testing.
type GeoReader interface {
	Lookup(ip netip.Addr) string
	Close() error
}

// OpenFunc opens a GeoIP database file and returns a GeoReader.
type OpenFunc func(path string) (GeoReader, error)

// noOpReader is a placeholder reader that returns "" for all lookups.
type noOpReader struct{}

func (noOpReader) Lookup(_ netip.Addr) string { return "" }
func (noOpReader) Close() error               { return nil }

// NoOpOpen is a placeholder OpenFunc for tests. Always returns a reader
// that returns empty string.
func NoOpOpen(_ string) (GeoReader, error) { return noOpReader{}, nil }

type mmdbReader struct {
	reader *maxminddb.Reader
}

type mmdbCountryRecord struct {
	Country struct {
		ISOCode string `maxminddb:"iso_code"`
	} `maxminddb:"country"`
	RegisteredCountry struct {
		ISOCode string `maxminddb:"iso_code"`
	} `maxminddb:"registered_country"`
}

func (m *mmdbReader) Lookup(ip netip.Addr) string {
	if m == nil || m.reader == nil || !ip.IsValid() {
		return ""
	}
	ip = ip.Unmap()
	var record mmdbCountryRecord
	if err := m.reader.Lookup(net.IP(ip.AsSlice()), &record); err != nil {
		return ""
	}
	if record.Country.ISOCode != "" {
		return strings.ToLower(record.Country.ISOCode)
	}
	if record.RegisteredCountry.ISOCode != "" {
		return strings.ToLower(record.RegisteredCountry.ISOCode)
	}
	return ""
}

func (m *mmdbReader) Close() error {
	if m == nil || m.reader == nil {
		return nil
	}
	return m.reader.Close()
}

// MMDBOpen opens a MaxMind-compatible mmdb database.
func MMDBOpen(path string) (GeoReader, error) {
	reader, err := maxminddb.Open(path)
	if err != nil {
		return nil, err
	}
	return &mmdbReader{reader: reader}, nil
}

// SingBoxOpen is kept as a compatibility alias; use MMDBOpen for generic mmdb.
func SingBoxOpen(path string) (GeoReader, error) {
	return MMDBOpen(path)
}

// ServiceConfig configures the GeoIP service.
type ServiceConfig struct {
	CacheDir       string             // directory where country.mmdb is stored
	DBFilename     string             // default "country.mmdb"
	UpdateSchedule string             // cron expression, default "0 7 * * *"
	OpenDB         OpenFunc           // function to open the database
	Downloader     netutil.Downloader // shared downloader for fetching releases
	EnableASN      bool               // load AS ownership data for node summaries
}

// ReleaseAPIURL is the GitHub API endpoint for the latest MetaCubeX rules release.
const ReleaseAPIURL = "https://api.github.com/repos/MetaCubeX/meta-rules-dat/releases/latest"

// Service provides GeoIP lookup with hot-reloading via RWMutex.
type Service struct {
	mu                sync.RWMutex
	reader            GeoReader // nil until first load
	asnDB             *maxminddb.Reader
	enableASN         bool
	categories        categoryDatabase
	categoryCheckedAt time.Time
	categoryFailed    bool

	cacheDir    string
	dbFilename  string
	openDB      OpenFunc
	downloader  netutil.Downloader
	cron        *cron.Cron
	cronEntryID cron.EntryID
	updateMu    sync.Mutex // serializes UpdateNow calls
	lifeCtx     context.Context
	lifeCancel  context.CancelFunc
}

func (s *Service) isStopped() bool {
	if s.lifeCtx == nil {
		return false
	}
	select {
	case <-s.lifeCtx.Done():
		return true
	default:
		return false
	}
}

// NewService creates a new GeoIP service.
func NewService(cfg ServiceConfig) *Service {
	if cfg.DBFilename == "" {
		cfg.DBFilename = "country.mmdb"
	}
	if cfg.UpdateSchedule == "" {
		cfg.UpdateSchedule = "0 7 * * *"
	}
	c := cron.New()
	lifeCtx, lifeCancel := context.WithCancel(context.Background())
	s := &Service{
		cacheDir:   cfg.CacheDir,
		dbFilename: cfg.DBFilename,
		openDB:     cfg.OpenDB,
		enableASN:  cfg.EnableASN,
		downloader: cfg.Downloader,
		cron:       c,
		lifeCtx:    lifeCtx,
		lifeCancel: lifeCancel,
	}

	// Schedule periodic updates.
	if s.enableASN {
		s.categories = categoryDatabase{BlobID: embeddedBlobID, Table: embeddedTable}
		// Check the small file metadata independently of the full MMDB schedule.
		_, _ = c.AddFunc("@every 1h", func() {
			if err := s.UpdateCategoriesNow(); err != nil {
				log.Printf("[geoip] scheduled category check failed: %v", err)
			}
		})
	}
	entryID, err := c.AddFunc(cfg.UpdateSchedule, func() {
		if err := s.UpdateNow(); err != nil {
			log.Printf("[geoip] scheduled update failed: %v", err)
		}
	})
	if err != nil {
		log.Printf("[geoip] invalid cron expression %q: %v", cfg.UpdateSchedule, err)
	} else {
		s.cronEntryID = entryID
	}

	return s
}

// Start loads cached databases and refreshes only those missing or stale.
func (s *Service) Start() error {
	dbPath := filepath.Join(s.cacheDir, s.dbFilename)
	info, err := os.Stat(dbPath)
	refreshCountry := true
	switch {
	case err == nil:
		if err := s.reloadReader(dbPath); err != nil {
			log.Printf("[geoip] failed to load initial db: %v", err)
		} else {
			refreshCountry = s.isStale(info.ModTime())
		}
	case !os.IsNotExist(err):
		return fmt.Errorf("geoip: stat db %s: %w", dbPath, err)
	}

	refreshASN := s.enableASN && s.loadCachedASN()
	if s.enableASN {
		s.loadCachedCategories()
	}
	if refreshCountry || s.enableASN {
		go func() {
			if err := s.update(refreshCountry, refreshASN); err != nil {
				log.Printf("[geoip] startup update failed: %v", err)
			}
		}()
	}
	s.cron.Start()
	return nil
}

// isStale returns true if the file's mtime is older than the expected
// cron schedule interval. Uses 2× the gap between two consecutive cron
// firings to tolerate jitter. Falls back to 32 days if the schedule
// cannot be determined.
func (s *Service) isStale(modTime time.Time) bool {
	entry := s.cron.Entry(s.cronEntryID)
	if entry.ID == 0 || entry.Schedule == nil {
		// Cron not configured — fall back to conservative default.
		return time.Since(modTime) > 32*24*time.Hour
	}

	// Compute the gap between two consecutive firings.
	now := time.Now()
	next := entry.Schedule.Next(now)
	nextNext := entry.Schedule.Next(next)
	interval := nextNext.Sub(next)
	if interval <= 0 {
		interval = 32 * 24 * time.Hour
	}

	// Stale if mtime is older than 2× the interval.
	return time.Since(modTime) > 2*interval
}

// Stop stops the cron scheduler and closes the reader.
func (s *Service) Stop() {
	if s.lifeCancel != nil {
		s.lifeCancel()
	}

	if s.cron != nil {
		// Wait for in-flight scheduled jobs to finish.
		<-s.cron.Stop().Done()
	}

	// Serialize Stop with UpdateNow to prevent post-stop reader reload.
	s.updateMu.Lock()
	defer s.updateMu.Unlock()

	s.mu.Lock()
	r := s.reader
	asn := s.asnDB
	s.asnDB = nil
	s.reader = nil
	s.mu.Unlock()
	if r != nil {
		r.Close()
	}
	if asn != nil {
		asn.Close()
	}
}

// Lookup returns the country code for the given IP address.
// Thread-safe: holds RLock for the entire duration of the lookup.
func (s *Service) Lookup(ip netip.Addr) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.reader == nil {
		return ""
	}
	return s.reader.Lookup(ip)
}

// releaseAsset represents a GitHub release asset.
type releaseAsset struct {
	Name               string  `json:"name"`
	Digest             *string `json:"digest"`
	BrowserDownloadURL string  `json:"browser_download_url"`
}

// releaseInfo represents a GitHub release.
type releaseInfo struct {
	TagName string         `json:"tag_name"`
	Assets  []releaseAsset `json:"assets"`
}

// UpdateNow refreshes the databases and checks the IPverse revision.
// Serialized via updateMu to prevent concurrent temp file races.
func (s *Service) UpdateNow() error {
	return s.update(true, s.enableASN)
}

// UpdateCategoriesNow checks IPverse without fetching the MMDB release.
func (s *Service) UpdateCategoriesNow() error {
	if !s.enableASN {
		return fmt.Errorf("geoip: ASN lookups disabled")
	}
	return s.update(false, false)
}

func (s *Service) update(country, asn bool) error {
	s.updateMu.Lock()
	defer s.updateMu.Unlock()

	if s.isStopped() {
		return context.Canceled
	}

	if s.downloader == nil {
		return fmt.Errorf("geoip: no downloader configured")
	}

	parent := context.Background()
	if s.lifeCtx != nil {
		parent = s.lifeCtx
	}
	ctx := parent
	if err := ctx.Err(); err != nil {
		return err
	}

	// An unavailable MMDB release must not block updating AS categories or
	// vice versa. Report category failures separately in the resource status.
	var dbErr error
	if country || asn {
		dbErr = s.updateDatabases(ctx, country, asn)
	}
	if s.enableASN && ctx.Err() == nil {
		err := s.updateCategories(ctx)
		s.mu.Lock()
		s.categoryFailed = err != nil
		if err == nil {
			s.categoryCheckedAt = time.Now()
		}
		s.mu.Unlock()
		if err != nil {
			if !country && !asn {
				return err
			}
			log.Printf("[geoip] AS category check failed: %v", err)
		}
	}
	return dbErr
}

func (s *Service) updateDatabases(ctx context.Context, country, asn bool) error {
	releaseBody, err := s.downloader.Download(ctx, ReleaseAPIURL)
	if err != nil {
		return fmt.Errorf("geoip: fetch release info: %w", err)
	}

	var release releaseInfo
	if err := json.Unmarshal(releaseBody, &release); err != nil {
		return fmt.Errorf("geoip: parse release info: %w", err)
	}

	// Use one release for both assets. An unavailable ASN database must not
	// interrupt country resolution, routing, or the last good ASN reader.
	var countryErr error
	if country {
		countryErr = s.updateAsset(ctx, release, s.dbFilename)
	}
	if asn && ctx.Err() == nil {
		if err := s.updateAsset(ctx, release, asnFilename); err != nil {
			log.Printf("[geoip] ASN update failed: %v", err)
		}
	}
	return countryErr
}

func (s *Service) updateAsset(ctx context.Context, release releaseInfo, filename string) error {
	// Find the asset URL and its SHA256 digest.
	dbURL, digest := "", ""
	for _, a := range release.Assets {
		if a.Name == filename {
			dbURL = a.BrowserDownloadURL
			if a.Digest != nil {
				digest = *a.Digest
			}
		}
	}
	if dbURL == "" {
		return fmt.Errorf("geoip: asset %q not found in release %s", filename, release.TagName)
	}
	expectedHash := parseSHA256Digest(digest)
	if expectedHash == "" {
		return fmt.Errorf("geoip: asset %q missing valid sha256 digest in release %s", filename, release.TagName)
	}

	// Download to a unique temporary file.
	dbData, err := s.downloader.Download(ctx, dbURL)
	if err != nil {
		return fmt.Errorf("geoip: download db: %w", err)
	}

	tmpFile, err := os.CreateTemp(s.cacheDir, filename+".tmp.*")
	if err != nil {
		return fmt.Errorf("geoip: create temp: %w", err)
	}
	tmpPath := tmpFile.Name()
	if _, err := tmpFile.Write(dbData); err != nil {
		tmpFile.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("geoip: write temp: %w", err)
	}
	tmpFile.Close()
	// Clean up temp on any error after this point.
	defer func() {
		os.Remove(tmpPath) // no-op if already renamed
	}()

	// Verify SHA256 before parsing or installing any data.
	if err := VerifySHA256(tmpPath, expectedHash); err != nil {
		return err
	}

	var asn *maxminddb.Reader
	if s.enableASN && filename == asnFilename {
		asn, err = openASN(dbData)
		if err != nil {
			return err
		}
	}

	// Atomic rename.
	if err := ctx.Err(); err != nil {
		if asn != nil {
			asn.Close()
		}
		return err
	}
	dbPath := filepath.Join(s.cacheDir, filename)
	if err := os.Rename(tmpPath, dbPath); err != nil {
		if asn != nil {
			asn.Close()
		}
		return fmt.Errorf("geoip: atomic replace: %w", err)
	}

	if asn != nil {
		s.replaceASN(asn)
		return nil
	}

	// Hot-reload the country reader.
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.reloadReader(dbPath)
}

// reloadReader atomically replaces the current reader with a new one.
// Safe: RLock holders finish before old reader is closed.
func (s *Service) reloadReader(path string) error {
	if s.openDB == nil {
		return fmt.Errorf("geoip: no OpenDB function configured")
	}
	newReader, err := s.openDB(path)
	if err != nil {
		return fmt.Errorf("geoip: open %s: %w", path, err)
	}
	s.mu.Lock()
	old := s.reader
	s.reader = newReader
	s.mu.Unlock()
	// Safe to close old: all RLock holders on old have released.
	if old != nil {
		old.Close()
	}
	return nil
}

// VerifySHA256 checks that the file at path has the expected SHA256 hash.
func VerifySHA256(path, expectedHex string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	got := sha256.Sum256(data)
	gotHex := hex.EncodeToString(got[:])
	if gotHex != expectedHex {
		return fmt.Errorf("geoip: sha256 mismatch: got %s, want %s", gotHex, expectedHex)
	}
	return nil
}

// LastUpdated returns the modification time of the database file.
func (s *Service) LastUpdated() time.Time {
	dbPath := filepath.Join(s.cacheDir, s.dbFilename)
	info, err := os.Stat(dbPath)
	if err != nil {
		return time.Time{}
	}
	return info.ModTime()
}

// NextScheduledUpdate returns the next cron-scheduled update time.
// Returns zero time if cron is not configured.
func (s *Service) NextScheduledUpdate() time.Time {
	if s.cron == nil {
		return time.Time{}
	}
	entry := s.cron.Entry(s.cronEntryID)
	return entry.Next
}

// parseSHA256Digest extracts hex hash from a "sha256:<hash>" formatted digest string.
func parseSHA256Digest(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	s = strings.ToLower(s)
	const prefix = "sha256:"
	if !strings.HasPrefix(s, prefix) {
		return ""
	}
	hash := strings.TrimSpace(strings.TrimPrefix(s, prefix))
	if len(hash) != 64 {
		return ""
	}
	if _, err := hex.DecodeString(hash); err != nil {
		return ""
	}
	return hash
}
