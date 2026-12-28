// Package ipverse compiles https://github.com/ipverse/as-metadata (CC0-1.0).
package ipverse

import (
	"archive/zip"
	"bytes"
	"crypto/sha1"
	"encoding/json"
	"fmt"
	"io"
)

// FromArchive reads only the expected file, without extracting it to disk.
func FromArchive(data []byte, size int64, expectedID string) (Table, error) {
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	for _, file := range z.File {
		if file.Name != "as-metadata-master/as.json" {
			continue
		}
		if file.UncompressedSize64 != uint64(size) {
			return nil, fmt.Errorf("IPverse file size changed")
		}
		r, err := file.Open()
		if err != nil {
			return nil, err
		}
		defer r.Close()
		table, id, err := Parse(r, size)
		if err != nil {
			return nil, err
		}
		if id != expectedID {
			return nil, fmt.Errorf("IPverse file differs from advertised Git blob")
		}
		return table, nil
	}
	return nil, fmt.Errorf("missing IPverse as.json")
}

// Parse hashes the Git blob and compiles its records in a single bounded pass.
func Parse(r io.Reader, size int64) (Table, string, error) {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", size)
	dec := json.NewDecoder(io.TeeReader(io.LimitReader(r, size+1), h))
	table, err := readTable(dec)
	if err != nil {
		return nil, "", err
	}
	// Read through EOF for trailing whitespace and ZIP checksum validation.
	if err := dec.Decode(new(struct{})); err != io.EOF {
		return nil, "", fmt.Errorf("invalid end of IPverse file")
	}
	return table, fmt.Sprintf("%x", h.Sum(nil)), nil
}

// Table packs four ASNs per byte, low bits first.
type Table []byte

func (t Table) Lookup(asn uint32) string {
	index := int(asn / 4)
	if index >= len(t) {
		return ""
	}
	code := (t[index] >> (2 * (asn % 4))) & 3
	return [...]string{"", "isp", "hosting", "other"}[code]
}

func readTable(dec *json.Decoder) (Table, error) {
	if token, err := dec.Token(); err != nil || token != json.Delim('[') {
		return nil, fmt.Errorf("expected IPverse array")
	}

	var table Table
	var counts [4]int
	for dec.More() {
		var record struct {
			ASN      uint32 `json:"asn"`
			Metadata struct {
				Category string `json:"category"`
			} `json:"metadata"`
		}
		if err := dec.Decode(&record); err != nil {
			return nil, err
		}
		var code byte
		switch record.Metadata.Category {
		case "isp":
			code = 1
		case "hosting":
			code = 2
		case "business", "education_research", "government_admin":
			code = 3
		case "":
			continue
		default:
			return nil, fmt.Errorf("unexpected category %q", record.Metadata.Category)
		}
		asn := record.ASN
		// Reject unexpected sparse input instead of allocating a huge table.
		if asn == 0 || asn >= 1<<24 {
			return nil, fmt.Errorf("unexpected ASN %d", asn)
		}
		index, shift := int(asn/4), 2*(asn%4)
		if index >= len(table) {
			table = append(table, make([]byte, index+1-len(table))...)
		}
		if table[index]&(3<<shift) != 0 {
			return nil, fmt.Errorf("duplicate ASN %d", asn)
		}
		table[index] |= code << shift
		counts[code]++
	}
	if token, err := dec.Token(); err != nil || token != json.Delim(']') {
		return nil, fmt.Errorf("incomplete IPverse array")
	}
	if counts[1] == 0 || counts[2] == 0 || counts[3] == 0 {
		return nil, fmt.Errorf("missing AS categories")
	}
	return table, nil
}
