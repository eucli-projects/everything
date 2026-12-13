package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

func decodeItem2(data []byte) (searchResult, int, error) {
	name, rest, err := readQueryString(data)
	if err != nil {
		return searchResult{}, 0, err
	}
	path, rest, err := readQueryString(rest)
	if err != nil {
		return searchResult{}, 0, err
	}
	if len(rest) < itemMetadataBytes {
		return searchResult{}, 0, fmt.Errorf("truncated metadata")
	}
	le := binary.LittleEndian
	size, modified, attrs := le.Uint64(rest), le.Uint64(rest[8:]), le.Uint32(rest[16:])
	row := searchResult{
		Name: name, Path: path, FullPath: filepath.Join(path, name),
		Kind: kindFromAttributes(attrs), ModifiedAt: formatFileTime(modified),
	}
	if size <= math.MaxInt64 {
		row.Size = strconv.FormatUint(size, 10)
	}
	return row, len(data) - len(rest) + itemMetadataBytes, nil
}

// Query2W strings are length-prefixed UTF-16LE followed by a separate NUL.
func readQueryString(data []byte) (string, []byte, error) {
	le := binary.LittleEndian
	if len(data) < 6 {
		return "", nil, fmt.Errorf("missing string length or terminator")
	}
	n := le.Uint32(data)
	if n > maxUTF16Units || int(n)*2+6 > len(data) {
		return "", nil, fmt.Errorf("invalid string length %d", n)
	}
	end := 4 + int(n)*2
	if le.Uint16(data[end:]) != 0 {
		return "", nil, fmt.Errorf("unterminated string")
	}
	var text strings.Builder
	text.Grow(int(n))
	for i := 4; i < end; i += 2 {
		r := rune(le.Uint16(data[i:]))
		if r == 0 {
			return "", nil, fmt.Errorf("embedded NUL in string")
		}
		if utf16.IsSurrogate(r) {
			i += 2
			// At end the next unit is the already validated terminator.
			r = utf16.DecodeRune(r, rune(le.Uint16(data[i:])))
			if r == utf8.RuneError {
				return "", nil, fmt.Errorf("unpaired UTF-16 surrogate")
			}
		}
		text.WriteRune(r)
	}
	return text.String(), data[end+2:], nil
}

func kindFromAttributes(attrs uint32) string {
	const directory = 0x10
	switch {
	case attrs == math.MaxUint32:
		return "unknown"
	case attrs&directory != 0:
		return "folder"
	default:
		return "file"
	}
}

// Match es.exe's local, minute-resolution text. Convert FILETIME ticks directly
// to seconds to avoid overflowing nanoseconds outside the 1678-2262 range.
func formatFileTime(ticks uint64) string {
	const (
		ticksPerSecond = 10_000_000
		unixEpoch      = 11_644_473_600
	)
	if ticks == 0 || ticks > math.MaxInt64 {
		return ""
	}
	return time.Unix(int64(ticks/ticksPerSecond)-unixEpoch, 0).Format("2006/01/02 15:04")
}
