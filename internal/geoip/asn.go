package geoip

import (
	"fmt"
	"log"
	"net/netip"
	"os"
	"path/filepath"

	"github.com/oschwald/maxminddb-golang"
)

const asnFilename = "GeoLite2-ASN.mmdb"

// Network describes the autonomous system announcing an IP prefix.
// The AS owner does not determine the type of subscriber or connection.
type Network struct {
	ASN          uint32 `maxminddb:"autonomous_system_number"`
	Organization string `maxminddb:"autonomous_system_organization"`
	Category     string `maxminddb:"-"`
}

// LookupNetwork only consults the local database. Missing records are normal.
func (s *Service) LookupNetwork(ip netip.Addr) Network {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return Network{}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.asnDB == nil {
		return Network{}
	}
	var result Network
	if err := s.asnDB.Lookup(ip.AsSlice(), &result); err != nil {
		return Network{}
	}
	result.Category = s.categories.Table.Lookup(result.ASN)
	return result
}

// Keep the verified bytes in memory so Windows can replace the cache file
// without closing the serving reader first.
func openASN(data []byte) (*maxminddb.Reader, error) {
	db, err := maxminddb.FromBytes(data)
	if err != nil {
		return nil, fmt.Errorf("geoip: open ASN database: %w", err)
	}
	if db.Metadata.DatabaseType != "GeoLite2-ASN" {
		db.Close()
		return nil, fmt.Errorf("geoip: unexpected ASN database type %q", db.Metadata.DatabaseType)
	}
	return db, nil
}

func (s *Service) replaceASN(db *maxminddb.Reader) {
	s.mu.Lock()
	old := s.asnDB
	s.asnDB = db
	s.mu.Unlock()
	if old != nil {
		old.Close()
	}
}

// loadCachedASN reports whether a background refresh is needed.
func (s *Service) loadCachedASN() bool {
	path := filepath.Join(s.cacheDir, asnFilename)
	info, err := os.Stat(path)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[geoip] stat ASN db: %v", err)
		}
		return true
	}
	data, err := os.ReadFile(path)
	if err != nil {
		log.Printf("[geoip] read ASN db: %v", err)
		return true
	}
	db, err := openASN(data)
	if err != nil {
		log.Printf("[geoip] %v", err)
		return true
	}
	s.replaceASN(db)
	return s.isStale(info.ModTime())
}
