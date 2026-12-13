package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// voidtools Everything 1.4 SDK, Everything_IPC.h. The payloads are packed
// little-endian DWORDs, even reply_hwnd on x64. Only COPYDATASTRUCT is native.
const (
	query2W             = 18
	query2HeaderBytes   = 7 * 4
	list2HeaderBytes    = 5 * 4
	item2Bytes          = 2 * 4
	requestFileName     = 0x01
	requestPath         = 0x02
	requestSize         = 0x10
	requestDateModified = 0x40
	requestAttributes   = 0x100
	query2Fields        = requestFileName | requestPath | requestSize | requestDateModified | requestAttributes
	sortNameAscending   = 1
	maxUTF16Units       = 32767
	maxStringBytes      = 4 + 2*(maxUTF16Units+1)
	itemMetadataBytes   = 8 + 8 + 4 // LARGE_INTEGER, FILETIME, DWORD
)

var errInvalidList = errors.New("invalid Everything Query2W response")

func (req indexQuery) fields() uint32 {
	if req.Limit == 0 {
		return 0
	}
	return query2Fields
}

func (req indexQuery) maxReplyBytes() uint32 {
	return list2HeaderBytes + req.Limit*(item2Bytes+2*maxStringBytes+itemMetadataBytes)
}

func (req indexQuery) marshalQuery2(hwnd, id uint32) ([]byte, error) {
	if len(req.Text) > 3*maxUTF16Units || !utf8.ValidString(req.Text) || strings.IndexByte(req.Text, 0) >= 0 {
		return nil, fmt.Errorf("invalid Everything query text")
	}
	text := utf16.Encode([]rune(req.Text))
	if len(text) > maxUTF16Units {
		return nil, fmt.Errorf("Everything query exceeds %d UTF-16 units", maxUTF16Units)
	}
	b := make([]byte, 0, query2HeaderBytes+2*(len(text)+1))
	for _, v := range [...]uint32{hwnd, id, 0, req.Offset, req.Limit, req.fields(), sortNameAscending} {
		b = binary.LittleEndian.AppendUint32(b, v)
	}
	for _, u := range text {
		b = binary.LittleEndian.AppendUint16(b, u)
	}
	return binary.LittleEndian.AppendUint16(b, 0), nil
}

func (req indexQuery) decodeList2(ctx context.Context, data []byte) (indexPage, error) {
	if len(data) < list2HeaderBytes || len(data) > int(req.maxReplyBytes()) {
		return indexPage{}, fmt.Errorf("%w: packet length %d", errInvalidList, len(data))
	}
	le := binary.LittleEndian
	total, n, offset := le.Uint32(data), le.Uint32(data[4:]), le.Uint32(data[8:])
	var expected uint32
	if req.Offset < total {
		expected = min(req.Limit, total-req.Offset)
	}
	if n != expected || n > maxSearchLimit {
		return indexPage{}, fmt.Errorf("%w: %d items for total %d", errInvalidList, n, total)
	}
	// With no rows, Everything can clamp the offset. The RPC always echoes
	// the requested offset and keeps the exact count from the header.
	if n > 0 && offset != req.Offset {
		return indexPage{}, fmt.Errorf("%w: unexpected offset %d", errInvalidList, offset)
	}
	if n != 0 && (le.Uint32(data[12:]) != req.fields() || le.Uint32(data[16:]) != sortNameAscending) {
		return indexPage{}, fmt.Errorf("%w: unexpected fields or sort order", errInvalidList)
	}
	end := list2HeaderBytes + item2Bytes*int(n)
	if end > len(data) {
		return indexPage{}, fmt.Errorf("%w: incomplete item table", errInvalidList)
	}
	page := indexPage{Total: total, Results: make([]searchResult, n)}
	for i := range page.Results {
		if err := ctx.Err(); err != nil {
			return indexPage{}, err
		}
		// Each ITEM2 holds flags and an absolute data offset, not a pointer.
		pos := int(le.Uint32(data[list2HeaderBytes+i*item2Bytes+4:]))
		if pos < end || pos >= len(data) {
			return indexPage{}, fmt.Errorf("%w: bad item %d offset", errInvalidList, i)
		}
		row, used, err := decodeItem2(data[pos:])
		if err != nil {
			return indexPage{}, fmt.Errorf("%w: item %d: %w", errInvalidList, i, err)
		}
		page.Results[i], end = row, pos+used
	}
	return page, nil
}
