package main

import (
	"fmt"
	"net/http"
)

// A trustless gateway answers with raw blocks and CARs only.
func main() {
	http.HandleFunc("/ipfs/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/vnd.ipld.car")
		fmt.Fprintf(w, "car for %s", r.URL.Path)
	})
	http.ListenAndServe(":8080", nil)
}
