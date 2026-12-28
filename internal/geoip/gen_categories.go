//go:build ignore

// Refresh the optional offline seed from IPverse as.json.
package main

import (
	"log"
	"os"

	"github.com/Resinat/Resin/internal/geoip/ipverse"
)

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: go run gen_categories.go /path/to/as.json")
	}
	data, err := os.Open(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	defer data.Close()
	info, err := data.Stat()
	if err != nil {
		log.Fatal(err)
	}
	table, id, err := ipverse.Parse(data, info.Size())
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile("as_categories.bin", table, 0644); err != nil {
		log.Fatal(err)
	}
	log.Printf("Set embeddedBlobID in category.go to %q", id)
}
