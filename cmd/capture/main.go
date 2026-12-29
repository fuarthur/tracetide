package main

import (
	"encoding/json"
	"fmt"
	"os"
)

func run() error {
	var recordings []recording
	for _, e := range experiments {
		rec, err := capture(e)
		if err != nil {
			return err
		}
		recordings = append(recordings, rec)
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(recordings)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
