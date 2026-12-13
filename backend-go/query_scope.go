package main

import (
	"fmt"
	"path/filepath"
	"strings"
)

// Everything 1.4 treats | as OR and <...> as a group. The directory is a
// separate, literal path term, including the separator (not a sibling prefix).
// Group the entire user expression, not just its first alternative.
func scopedSearchText(query, scope string) (string, error) {
	if scope == "" {
		return query, nil
	}
	if strings.ContainsAny(scope, `"*?`) {
		return "", fmt.Errorf("search scope must be a literal directory path")
	}
	if !balancedSearchGroup(query) {
		return "", fmt.Errorf("unbalanced quotes or groups in scoped Everything query")
	}
	path := strings.TrimRight(scope, `\/`) + `\`
	return `diacritics:path:"` + path + `" <` + query + `>`, nil
}

func balancedSearchGroup(query string) bool {
	var quoted bool
	depth := 0
	for i, c := range query {
		switch {
		case c == '"':
			quoted = !quoted
		case quoted || (c != '<' && c != '>'):
			continue
		case isSearchComparison(query, i):
			// e.g. size:>1kb and dm:<today are not group delimiters.
			continue
		case c == '<':
			depth++
		case depth == 0:
			return false
		default:
			depth--
		}
	}
	return !quoted && depth == 0
}

func isSearchComparison(text string, i int) bool {
	if i == 0 || text[i-1] != ':' || i+1 >= len(text) || strings.ContainsRune(" <>|\t\r\n", rune(text[i+1])) {
		return false
	}
	start := strings.LastIndexAny(text[:i-1], " \t\r\n!|<:") + 1
	switch strings.ToLower(text[start : i-1]) {
	case "size", "len", "parents", "childcount", "childfilecount", "childfoldercount",
		"dm", "dc", "da", "datemodified", "datecreated", "dateaccessed", "rc", "recentchange", "runcount":
		return true
	}
	return false
}

// Don't silently filter an escaped page: that would expose an incorrect total
// and make offsets unreliable. Fail the whole request instead.
func validateSearchScope(scope string, rows []searchResult) error {
	if scope == "" {
		return nil
	}
	for _, row := range rows {
		rel, err := filepath.Rel(scope, row.FullPath)
		if err != nil || !filepath.IsLocal(rel) || rel == "." {
			return fmt.Errorf("Everything returned a result outside the search scope")
		}
	}
	return nil
}
