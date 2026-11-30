严格输出 JSON（不要 JSON 之外的文字）：

```json
{
  "answer": "给你的回答正文",
  "findingOps": [
    { "op": "updateFinding", "id": "f-xxxx", "severity": "block", "problem": "改写后的问题", "fix": "修法" },
    { "op": "removeFinding", "id": "f-yyyy", "dismiss": true },
    { "op": "addFinding", "file": "当前文件路径", "line": 3, "severity": "suggest", "problem": "问题", "fix": "修法" }
  ]
}
```

findingOps 只用于按 id 修改「该文件当前的 finding」：id 见 review_get_findings；updateFinding / removeFinding 只能操作当前文件的 finding，addFinding 的 file 必须等于当前文件路径。某条不成立用 `removeFinding` + `dismiss: true`；重复条目用 `removeFinding`（不 dismiss）；要改 severity 用 `updateFinding`。没有要改的就输出空数组。不要通过 answer 代替操作。
