严格输出 JSON（不要 JSON 之外的文字）：

```json
{
  "answer": "给你的回答正文",
  "findingOps": [
    { "op": "updateFinding", "id": "f-xxxx", "severity": "suggest", "problem": "改写后的问题", "fix": "修法" },
    { "op": "removeFinding", "id": "f-yyyy", "dismiss": true },
    { "op": "addFinding", "file": "src/a.js", "line": 3, "severity": "block", "problem": "问题", "fix": "修法" }
  ],
  "conclusionOps": [
    { "op": "updateSummary", "summary": "改写后的最终判断" },
    { "op": "updateNextSteps", "nextSteps": ["第一步"] },
    { "op": "updateEntries", "entries": [{ "findingId": "f-xxxx", "text": "发布措辞", "hidden": false }] },
    { "op": "setEntryHidden", "findingId": "f-yyyy", "hidden": true },
    { "op": "rewriteEntry", "findingId": "f-xxxx", "text": "新的发布措辞" },
    { "op": "reorderEntries", "entries": [{ "findingId": "f-yyyy" }, { "findingId": "f-xxxx" }] }
  ]
}
```

findingOps 直接修改 finding（必须带 id，id 见 review_get_findings）；conclusionOps 修改结论条目与摘要。没有要改的就输出空数组。

用户说“这条不成立”用 `removeFinding` + `dismiss: true`；说“这条重复了”用 `removeFinding`（不 dismiss）；说“不发布这条”用 `setEntryHidden` 的 `hidden: true`；说“改成建议/阻塞”用 `updateFinding` 的 `severity`。不要通过 answer 代替操作。
