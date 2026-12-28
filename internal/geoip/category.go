package geoip

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/Resinat/Resin/internal/geoip/ipverse"
)

const (
	categoryInfoURL  = "https://api.github.com/repos/ipverse/as-metadata/contents/as.json?ref=master"
	categoryDataURL  = "https://codeload.github.com/ipverse/as-metadata/zip/refs/heads/master"
	categoryFilename = "as_categories.json"
	embeddedBlobID   = "186620f4748eb00d33f9f053da3d2d2c72d323f3"
)

// IPverse as-metadata (CC0-1.0). Available before the first successful update.
//
//go:embed as_categories.bin
var embeddedTable ipverse.Table

// A single cache file keeps the upstream revision and the packed table together.
type categoryDatabase struct {
	BlobID   string            `json:"blob_id"`
	Table    ipverse.Table     `json:"table"`
	Checksum [sha256.Size]byte `json:"checksum"`
}

func (s *Service) loadCachedCategories() {
	data, err := os.ReadFile(filepath.Join(s.cacheDir, categoryFilename))
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	var cached categoryDatabase
	if err == nil {
		err = json.Unmarshal(data, &cached)
	}
	if err != nil || len(cached.Table) == 0 || sha256.Sum256(cached.Table) != cached.Checksum {
		log.Print("[geoip] invalid AS category cache, using embedded categories")
		return
	}
	s.mu.Lock()
	s.categories = cached
	s.mu.Unlock()
}

// CategoryStatus reports the last successful version check and whether the
// most recent attempt failed. Failed checks never discard the active table.
func (s *Service) CategoryStatus() (time.Time, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.categoryCheckedAt, s.categoryFailed
}

// Called with updateMu held. Readers continue using the previous table during
// download, compilation and persistence.
func (s *Service) updateCategories(ctx context.Context) error {
	body, err := s.downloader.Download(ctx, categoryInfoURL)
	if err != nil {
		return err
	}
	var info struct {
		SHA  string `json:"sha"`
		Size int64  `json:"size"`
	}
	if err := json.Unmarshal(body, &info); err != nil {
		return err
	}
	if _, err := hex.DecodeString(info.SHA); err != nil || len(info.SHA) != 40 || info.Size <= 0 || info.Size > 128<<20 {
		return fmt.Errorf("invalid IPverse file metadata")
	}
	s.mu.RLock()
	current := s.categories.BlobID
	s.mu.RUnlock()
	if info.SHA == current {
		return nil
	}

	body, err = s.downloader.Download(ctx, categoryDataURL)
	if err != nil {
		return err
	}
	// A branch update between requests or a stale CDN response must not
	// replace the active data with a file belonging to another revision.
	table, err := ipverse.FromArchive(body, info.Size, info.SHA)
	if err != nil {
		return err
	}
	next := categoryDatabase{BlobID: info.SHA, Table: table, Checksum: sha256.Sum256(table)}
	tmp, err := os.CreateTemp(s.cacheDir, categoryFilename+".tmp.*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	err = json.NewEncoder(tmp).Encode(next)
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(s.cacheDir, categoryFilename)); err != nil {
		return err
	}
	s.mu.Lock()
	s.categories = next
	s.mu.Unlock()
	log.Printf("[geoip] loaded IPverse AS categories %s", info.SHA)
	return nil
}
