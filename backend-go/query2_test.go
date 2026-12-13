package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"math"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

func TestQuery2WRequest(t *testing.T) {
	q := indexQuery{Text: "龙💚", Offset: 0x12345678, Limit: 500}
	got, err := q.marshalQuery2(0x4030201, 0x9080706)
	want := []byte{
		1, 2, 3, 4, 6, 7, 8, 9, 0, 0, 0, 0, 0x78, 0x56, 0x34, 0x12,
		0xf4, 1, 0, 0, 0x53, 1, 0, 0, 1, 0, 0, 0,
		0x99, 0x9f, 0x3d, 0xd8, 0x9a, 0xdc, 0, 0,
	}
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("Query2W bytes = %x (%v), want %x", got, err, want)
	}
	for _, text := range []string{"a\x00b", "\xff", strings.Repeat("💚", 16384)} {
		if _, err := (indexQuery{Text: text}).marshalQuery2(1, 1); err == nil {
			t.Errorf("accepted invalid query of %d bytes", len(text))
		}
	}
}

func TestCountOnlyQuery2W(t *testing.T) {
	req := indexQuery{}
	encoded, err := req.marshalQuery2(10, 100)
	if err != nil || len(encoded) != 30 || !bytes.Equal(encoded[12:24], make([]byte, 12)) || !bytes.Equal(encoded[28:], []byte{0, 0}) {
		t.Fatalf("empty count request must set offset, max and fields to zero: %x, %v", encoded, err)
	}
	data := list2Header(math.MaxUint32, 0, 0)
	page, err := req.decodeList2(context.Background(), data)
	if err != nil || page.Total != math.MaxUint32 || page.Results == nil || len(page.Results) != 0 {
		t.Fatalf("count page: %+v, %v", page, err)
	}
	if _, err := req.decodeList2(context.Background(), append(data, 0)); !errors.Is(err, errInvalidList) {
		t.Fatalf("count accepted extra payload: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := countIndexMatches(ctx, "", ""); !errors.Is(err, context.Canceled) {
		t.Errorf("pre-canceled count: %v", err)
	}
}

func list2Header(total, count, offset uint32) []byte {
	var b []byte
	for _, v := range []uint32{total, count, offset, 0x153, 1} {
		b = binary.LittleEndian.AppendUint32(b, v)
	}
	return b
}

func list2Row(name, path string, size, ticks uint64, attrs uint32) []byte {
	le := binary.LittleEndian
	var row []byte
	for _, text := range []string{name, path} {
		units := utf16.Encode([]rune(text))
		row = le.AppendUint32(row, uint32(len(units)))
		for _, u := range units {
			row = le.AppendUint16(row, u)
		}
		row = le.AppendUint16(row, 0)
	}
	row = le.AppendUint64(row, size)
	row = le.AppendUint64(row, ticks)
	return le.AppendUint32(row, attrs)
}

func list2Data(rows ...[]byte) []byte {
	data := list2Header(10, uint32(len(rows)), 2)
	pos := 20 + 8*len(rows)
	for _, row := range rows {
		data = binary.LittleEndian.AppendUint32(data, 0)
		data = binary.LittleEndian.AppendUint32(data, uint32(pos))
		pos += len(row)
	}
	return bytes.Join(append([][]byte{data}, rows...), nil)
}

func TestQuery2WResultsWithoutStat(t *testing.T) {
	stamp := time.Date(2026, time.May, 3, 8, 30, 57, 0, time.Local)
	ticks := uint64(stamp.Unix()+11644473600)*10000000 + 1234
	path := filepath.Join("missing", "目录")
	data := list2Data(
		list2Row("测试, 💚.txt", path, 10262384, ticks, 0x20),
		list2Row("folder", path, 0, 0, 0x12),
		list2Row("unknown", path, math.MaxUint64, math.MaxUint64, math.MaxUint32),
	)
	req := indexQuery{Offset: 2, Limit: 3}
	page, err := req.decodeList2(context.Background(), data)
	if err != nil || page.Total != 10 || len(page.Results) != 3 {
		t.Fatalf("page: %+v, %v", page, err)
	}
	want := searchResult{Name: "测试, 💚.txt", Path: path, FullPath: filepath.Join(path, "测试, 💚.txt"), Kind: "file", Size: "10262384", ModifiedAt: "2026/05/03 08:30"}
	if page.Results[0] != want || page.Results[1].Kind != "folder" || page.Results[1].Size != "0" || page.Results[1].ModifiedAt != "" ||
		page.Results[2].Kind != "unknown" || page.Results[2].Size != "" || page.Results[2].ModifiedAt != "" {
		t.Fatalf("incorrect field conversion: %+v", page.Results)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := req.decodeList2(ctx, data); !errors.Is(err, context.Canceled) {
		t.Fatalf("decode after cancellation: %v", err)
	}
}

func TestQuery2WBounds(t *testing.T) {
	ctx := context.Background()
	row := list2Row("A", "path", 12, 0, 0x80)
	valid := list2Data(row, row)
	req := indexQuery{Offset: 2, Limit: 2}
	for n := 0; n < len(valid); n++ {
		if _, err := req.decodeList2(ctx, valid[:n]); !errors.Is(err, errInvalidList) {
			t.Fatalf("accepted truncation at %d: %v", n, err)
		}
	}
	for _, field := range []struct{ pos, value uint32 }{
		{0, 3}, {4, math.MaxUint32}, {4, 0}, {8, 3}, {12, 1}, {16, 2},
		{24, 35}, {24, math.MaxUint32}, {32, 36}, {36, math.MaxUint32}, {40, 0}, {40, 0xd800}, {40, 0xdc00}, {42, 1},
	} {
		packet := bytes.Clone(valid)
		binary.LittleEndian.PutUint32(packet[field.pos:], field.value)
		if _, err := req.decodeList2(ctx, packet); !errors.Is(err, errInvalidList) {
			t.Errorf("accepted invalid DWORD %+v: %v", field, err)
		}
	}
	req.Offset = math.MaxUint32
	page, err := req.decodeList2(ctx, list2Header(7, 0, 7))
	if err != nil || page.Total != 7 || page.Results == nil || len(page.Results) != 0 {
		t.Fatalf("past end: %+v, %v", page, err)
	}
}
