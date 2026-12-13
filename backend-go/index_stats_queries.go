package main

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
)

// Both arms are literal terms, not full-path regexes over the entire index.
// wfn matches the folder itself (not a same-name file); the trailing separator
// keeps siblings out. normalizeIndexFolder rejects quotes and wildcards.
func indexFolderQuery(folder string) string {
	root := `diacritics:folder:wfn:"` + folder + `"`
	path := `\` + folder
	if filepath.IsAbs(folder) {
		root = `diacritics:folder:path:wfn:"` + folder + `"`
		path = folder
	}
	return `<` + root + `|diacritics:path:"` + path + `\">`
}

// A saved parent or a preset on any ancestor hides the whole candidate even
// if the draft simultaneously removes that saved rule.
func alreadyExcluded(folder string, applied []string) bool {
	for {
		name := filepath.Base(folder)
		for _, rule := range applied {
			if strings.EqualFold(rule, folder) || strings.EqualFold(rule, name) {
				return true
			}
		}
		parent := filepath.Dir(folder)
		if parent == folder || !filepath.IsAbs(folder) {
			return false
		}
		folder = parent
	}
}

func (stats *indexResourceStats) countEntries(ctx context.Context, count indexCountFunc, roots, applied, draft []string) error {
	run := func(label, query string) (uint32, error) {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		n, err := count(ctx, stats.InstanceName, query)
		if err != nil {
			return 0, fmt.Errorf("统计%s失败：%w", label, err)
		}
		return n, ctx.Err()
	}
	total, err := run("索引总条数", "")
	if err != nil {
		return err
	}
	stats.TotalCount = total
	stats.Drives = make([]indexDriveStats, 0, len(roots))
	for _, root := range roots {
		// A drive colon is not valid inside a Windows directory or file name.
		n, err := run(root, `diacritics:path:"`+strings.TrimSuffix(root, `\`)+`"`)
		if err != nil {
			return err
		}
		stats.Drives = append(stats.Drives, indexDriveStats{Root: root, Count: n})
	}
	return stats.countRules(run, applied, draft)
}

func (stats *indexResourceStats) countRules(run func(string, string) (uint32, error), applied, draft []string) error {
	stats.Rules = make([]indexRuleStats, 0, len(draft))
	queries := make([]string, 0, len(draft))
	var largest uint32
	var upperBound uint64
	for _, folder := range draft {
		rule := indexRuleStats{Folder: folder}
		if !alreadyExcluded(folder, applied) {
			query := indexFolderQuery(folder)
			n, err := run(folder, query)
			if err != nil {
				return err
			}
			rule.Count = &n
			queries = append(queries, query)
			largest = max(largest, n)
			upperBound += uint64(n)
		}
		stats.Rules = append(stats.Rules, rule)
	}
	if len(queries) == 0 {
		return nil
	}
	// Only Everything can deduplicate overlapping matches without listing them.
	union := largest
	if len(queries) > 1 {
		n, err := run("排除项并集", strings.Join(queries, "|"))
		if err != nil {
			return err
		}
		union = n
	}
	if union < largest || uint64(union) > upperBound || union > stats.TotalCount {
		return fmt.Errorf("统计期间索引条数发生变化，请重新统计")
	}
	stats.UnionCount = &union
	return nil
}
