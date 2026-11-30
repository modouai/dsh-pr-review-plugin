// Package-local browser chunk. Registered by __ModuleLoader__.load and materialized on
// first require.async from client.js; it shares no scope with the entry.
window.__ModuleLoader__.load({
  id: '@modouai/dsh-pr-review',
  chunk: 'client.conclusion.js',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Conclusion, feedback and coverage rendering, plus the markdown renderer they share. */
    return function createConclusion({ core }) {
      const {
        Btn, fill, formatClock, shortSha, text, fileLineLabel,
      } = core;

      /** Inline markdown for platform text: code, bold, italic and http(s) links only. */
      function inlineMarkdown(source) {
        const nodes = [];
        const pattern = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))|(\*[^*\n]+\*)/g;
        let last = 0;
        let match = pattern.exec(source);
        while (match !== null) {
          if (match.index > last) nodes.push(source.slice(last, match.index));
          const token = match[0];
          if (token.startsWith('`')) {
            nodes.push(h('code', { key: nodes.length }, token.slice(1, -1)));
          } else if (token.startsWith('**')) {
            nodes.push(h('strong', { key: nodes.length }, token.slice(2, -2)));
          } else if (token.startsWith('[')) {
            const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
            nodes.push(link === null
              ? token
              : h('a', { key: nodes.length, href: link[2], target: '_blank', rel: 'noreferrer' }, link[1]));
          } else {
            nodes.push(h('em', { key: nodes.length }, token.slice(1, -1)));
          }
          last = match.index + token.length;
          match = pattern.exec(source);
        }
        if (last < source.length) nodes.push(source.slice(last));
        return nodes.length === 0 ? [source] : nodes;
      }

      /**
       * Minimal markdown renderer for text copied from the code platform (comments): headings,
       * lists, quotes, code fences, rules and paragraphs. It builds React nodes only, so platform
       * text is never injected as HTML — markup such as `<script>` stays literal.
       */
      function renderMarkdown(source) {
        const raw = typeof source === 'string' ? source.replace(/\r\n?/g, '\n') : '';
        if (raw.trim() === '') return null;
        const blocks = [];
        let paragraph = [];
        let list = null;
        let fence = null;
        const flushParagraph = () => {
          if (paragraph.length === 0) return;
          blocks.push(h('p', { key: `p${blocks.length}` }, inlineMarkdown(paragraph.join(' '))));
          paragraph = [];
        };
        const flushList = () => {
          if (list === null) return;
          blocks.push(h(
            list.ordered ? 'ol' : 'ul',
            { key: `l${blocks.length}`, className: 'prr-md-list' },
            list.items.map((item, index) => h('li', { key: index }, inlineMarkdown(item))),
          ));
          list = null;
        };
        for (const line of raw.split('\n')) {
          if (fence !== null) {
            if (/^\s*```/.test(line)) {
              blocks.push(h('pre', { key: `c${blocks.length}` }, fence.join('\n')));
              fence = null;
            } else {
              fence.push(line);
            }
            continue;
          }
          if (/^\s*```/.test(line)) {
            flushParagraph();
            flushList();
            fence = [];
            continue;
          }
          if (/^\s*$/.test(line)) {
            flushParagraph();
            flushList();
            continue;
          }
          if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            flushParagraph();
            flushList();
            blocks.push(h('hr', { key: `h${blocks.length}` }));
            continue;
          }
          const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
          if (heading !== null) {
            flushParagraph();
            flushList();
            blocks.push(h(
              `h${Math.min(3, heading[1].length)}`,
              { key: `t${blocks.length}`, className: 'prr-md-h' },
              inlineMarkdown(heading[2]),
            ));
            continue;
          }
          const quote = /^\s*>\s?(.*)$/.exec(line);
          if (quote !== null) {
            flushParagraph();
            flushList();
            blocks.push(h('blockquote', { key: `q${blocks.length}` }, inlineMarkdown(quote[1])));
            continue;
          }
          const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
          if (ordered !== null) {
            flushParagraph();
            if (list === null || list.ordered !== true) {
              flushList();
              list = { ordered: true, items: [] };
            }
            list.items.push(ordered[1]);
            continue;
          }
          const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
          if (bullet !== null) {
            flushParagraph();
            if (list === null || list.ordered !== false) {
              flushList();
              list = { ordered: false, items: [] };
            }
            list.items.push(bullet[1]);
            continue;
          }
          flushList();
          paragraph.push(line.trim());
        }
        if (fence !== null) blocks.push(h('pre', { key: `c${blocks.length}` }, fence.join('\n')));
        flushParagraph();
        flushList();
        return blocks.length === 0 ? null : h('div', { className: 'prr-md' }, blocks);
      }

      /**
       * Full per-verdict labels for the mirrored conclusion title, matching the host's
       * comment heading (## PR 审查结论：<label> in llm.js COMMENT_VERDICT_LABELS).
       */
      const VERDICT_FULL_KEYS = {
        block: 'verdictFullBlock',
        suggest: 'verdictFullSuggest',
        pass: 'verdictFullPass',
      };

      /**
       * The conclusion decision, rendered from the server-resolved view: each entry already
       * carries its finding (id, file, line, severity) and the publish wording. Hidden entries
       * stay visible here but never enter the published comment.
       */
      function ConclusionBlock(props) {
        const {
          view, t, onOpenFile, includeControl, metaLine, stale, onRefreeze, onToggleHidden,
        } = props;
        if (view === null || view === undefined) return null;
        const section = (title, items, emptyLabel, numberFrom) => {
          const list = items ?? [];
          return h('div', null,
            h('div', { className: 'prr-h2' }, title),
            list.length === 0
              ? h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, emptyLabel))
              : h('div', { className: 'prr-card' }, list.map((entry, index) => h(
                'div',
                { className: 'prr-rowitem', key: entry.findingId },
                includeControl !== null && includeControl !== undefined && entry.hidden !== true
                  ? h('label', { className: 'prr-include', title: t('publishInclude') },
                      h('input', {
                        type: 'checkbox',
                        checked: includeControl.isSelected(entry.findingId),
                        onChange: () => includeControl.onToggle(entry.findingId),
                      }))
                  : null,
                h('span', { className: 'prr-rownum' }, `${(numberFrom ?? 1) + index}.`),
                h('div', { className: 'prr-rowmain' },
                  entry.finding.file === '' ? null : h('button', {
                    type: 'button',
                    className: 'prr-linklike prr-filetag',
                    onClick: () => onOpenFile(entry.finding.file, entry.finding.line),
                    title: fileLineLabel(entry.finding.file, entry.finding.line),
                  }, fileLineLabel(entry.finding.file, entry.finding.line)),
                  h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                    h('div', { className: 'prr-text', style: { flex: 1 } }, entry.text),
                    entry.hidden ? h('span', { className: 'prr-tag' }, t('entryHidden')) : null,
                    onToggleHidden
                      ? h('button', {
                          type: 'button',
                          className: 'prr-linklike',
                          onClick: () => onToggleHidden(entry.findingId),
                        }, entry.hidden ? t('entryUnhide') : t('entryHide'))
                      : null,
                  ),
                ),
              ))),
          );
        };
        return h('div', null,
          h('div', { className: 'prr-conclusion-head' },
            h('div', { className: 'prr-conclusion-title' }, fill(t('conclusionTitle'), {
              verdict: t(VERDICT_FULL_KEYS[view.verdict] ?? 'verdictFullSuggest'),
            })),
          ),
          stale
            ? h('div', { className: 'prr-notice' },
                t('conclusionStale'),
                onRefreeze
                  ? h('button', { type: 'button', className: 'prr-linklike', onClick: onRefreeze }, t('refreeze'))
                  : null)
            : null,
          h('div', { className: 'prr-card' },
            metaLine === undefined || metaLine === null ? null : h('div', { className: 'prr-conclusion-meta' }, metaLine),
            h('div', { className: 'prr-text' }, view.summary),
          ),
          section(t('blockers'), view.blockers, t('noBlockers'), 1),
          section(t('suggestions'), view.suggestions, t('noneYet'), view.blockers.length + 1),
          h('div', null,
            h('div', { className: 'prr-h2' }, t('nextSteps')),
            view.nextSteps.length === 0
              ? h('div', { className: 'prr-card' }, h('div', { className: 'prr-subtle' }, t('noneYet')))
              : h('div', { className: 'prr-card' }, view.nextSteps.map((step, index) => h(
                  'div',
                  { className: 'prr-rowitem', key: index },
                  h('span', { className: 'prr-nextbox', 'aria-hidden': 'true' }),
                  h('div', { className: 'prr-rowmain prr-text' }, step),
                ))),
          ),
        );
      }

      /** Developer feedback on the published comment of the previous round. */
      function FeedbackBlock(props) {
        const { feedback, t, canCheck, onCheckFeedback, feedbackBusy, hasBaseline } = props;
        const comments = Array.isArray(feedback?.comments) ? feedback.comments : [];
        const notes = Array.isArray(feedback?.notes) ? feedback.notes : [];
        const emptyText = hasBaseline === true ? t('feedbackEmpty') : t('feedbackNoBaseline');
        return h(
          'div',
          null,
          h(
            'div',
            { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            h('div', { className: 'prr-h2', style: { margin: 0 } }, t('feedbackTitle')),
            canCheck === true
              ? h(Btn, {
                  label: feedbackBusy ? t('feedbackChecking') : t('feedbackCheck'),
                  small: true,
                  disabled: feedbackBusy === true,
                  onClick: onCheckFeedback,
                })
              : null,
          ),
          comments.length === 0 && notes.length === 0
            ? h('div', { className: 'prr-subtle', style: { marginTop: '6px' } }, emptyText)
            : h(
                'div',
                { className: 'prr-card', style: { marginTop: '6px' } },
                comments.map((comment, index) =>
                  h(
                    'div',
                    { className: 'prr-fb-comment', key: comment.id ?? index },
                    h('div', { className: 'prr-fb-meta' }, `${comment.author} · ${comment.createdAt}`),
                    h(
                      'div',
                      { className: 'prr-fb-body' },
                      renderMarkdown(comment.body) ?? h('span', null, text(comment.body)),
                    ),
                  ),
                ),
                notes.map((note, index) =>
                  h('div', { className: 'prr-fb-reason', key: `note-${index}` }, note),
                ),
              ),
        );
      }

      /** Published review comments that belong to one round. */
      function PublishedBlock(props) {
        const { entries, t } = props;
        if (!Array.isArray(entries) || entries.length === 0) return null;
        return h(
          'div',
          null,
          h('div', { className: 'prr-h2' }, t('publishedTitle')),
          h(
            'div',
            { className: 'prr-card' },
            entries.map((entry, index) =>
              h(
                'div',
                { className: 'prr-rowitem', key: entry.id ?? index },
                h(
                  'div',
                  { className: 'prr-rowmain' },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h(
                      'span',
                      { className: 'prr-subtle' },
                      [
                        typeof entry.round === 'number' ? `#${entry.round}` : '',
                        typeof entry.snapshotVersion === 'number' ? `v${entry.snapshotVersion}` : '',
                        typeof entry.publishedAt === 'number' && entry.publishedAt > 0
                          ? formatClock(entry.publishedAt)
                          : '',
                      ]
                        .filter((part) => part !== '')
                        .join(' · '),
                    ),
                    typeof entry.url === 'string' && entry.url !== ''
                      ? h(
                          'a',
                          {
                            className: 'prr-linklike',
                            style: { width: 'auto', fontSize: '12px' },
                            href: entry.url,
                            target: '_blank',
                            rel: 'noreferrer',
                          },
                          t('commentLink'),
                        )
                      : null,
                  ),
                ),
              ),
            ),
          ),
        );
      }

      /**
       * Resolve an immutable round snapshot into the entry shape the server sends for the live
       * `conclusionView`. The live view always comes from the server; a historical snapshot is
       * rendered from its own frozen findings + entry references, and its verdict is read from
       * the snapshot verbatim (never re-derived).
       */
      function conclusionViewFromSnapshot(snapshot) {
        if (snapshot === null || snapshot === undefined) return null;
        const findings = Array.isArray(snapshot.findings) ? snapshot.findings : [];
        const byId = new Map(findings.map((finding) => [finding.id, finding]));
        const order = new Map(
          (Array.isArray(snapshot.report?.order) ? snapshot.report.order : [])
            .map((item, index) => [item.file, index]),
        );
        const weight = (severity) => (severity === 'block' ? 0 : 1);
        const conclusion = snapshot.conclusion ?? {};
        const entryList = Array.isArray(conclusion.entries) && conclusion.entries.length > 0
          ? conclusion.entries
          : [...findings]
            .sort((left, right) => weight(left.severity) - weight(right.severity)
              || (order.get(left.file) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.file) ?? Number.MAX_SAFE_INTEGER)
              || (left.line ?? 0) - (right.line ?? 0)
              || (String(left.id ?? '') < String(right.id ?? '') ? -1 : String(left.id ?? '') > String(right.id ?? '') ? 1 : 0))
            .map((finding) => ({ findingId: finding.id }));
        const resolved = entryList.flatMap((entry) => {
          const finding = byId.get(entry.findingId);
          if (finding === undefined) return [];
          return [{
            finding,
            findingId: entry.findingId,
            text: typeof entry.text === 'string' ? entry.text : finding.problem,
            hidden: entry.hidden === true,
          }];
        });
        return {
          verdict: snapshot.verdict,
          summary: typeof conclusion.summary === 'string' ? conclusion.summary : '',
          nextSteps: Array.isArray(conclusion.nextSteps) ? [...conclusion.nextSteps] : [],
          all: resolved,
          blockers: resolved.filter((item) => item.finding.severity === 'block'),
          suggestions: resolved.filter((item) => item.finding.severity === 'suggest'),
        };
      }

      /**
       * Expanded body of the stale warning: the server reports only the flag, so the notice
       * names the state without guessing which files or report pieces changed.
       */
      function staleDetailOf(info, coverageIncomplete, t) {
        return h('div', { className: 'prr-dock-tip' }, t('conclusionStale'));
      }

      /**
       * One-line conclusion metadata: commit, round, snapshot generation time, coverage,
       * human edit and published state. It reads the frozen snapshot (`createdAt`, `version`,
       * `source`, `coverage`) rather than live review fields, so historical rounds and the
       * current draft cannot disagree about what the line describes.
       */
      function conclusionMetaLine(roundNumber, snapshot, publishedEntries, t, headSha) {
        const parts = [];
        if (typeof headSha === 'string' && headSha !== '') parts.push(`commit ${shortSha(headSha)}`);
        parts.push(fill(t('metaRound'), { round: roundNumber }));
        const stamp = formatClock(typeof snapshot?.createdAt === 'number' ? snapshot.createdAt : 0);
        if (stamp !== '') parts.push(fill(t('metaGeneratedAt'), { time: stamp }));
        const coverage = snapshot?.coverage ?? null;
        if (
          coverage !== null
          && coverage !== undefined
          && typeof coverage.total === 'number'
          && coverage.total > 0
        ) {
          parts.push(
            fill(t('metaCoverage'), {
              analyzed: typeof coverage.analyzed === 'number' ? coverage.analyzed : 0,
              total: coverage.total,
            }),
          );
        }
        if (snapshot?.source === 'human') parts.push(t('metaHumanEdited'));
        const published = Array.isArray(publishedEntries) && publishedEntries.some(
          (entry) => entry !== null && entry !== undefined && entry.snapshotVersion === snapshot?.version,
        );
        if (published) parts.push(t('metaPublished'));
        return parts.join(' · ');
      }

      /**
       * Whole-review footer: the conclusion/publish actions plus the coverage and staleness
       * notices. Rendered above the composer (session takeover or embedded footer), never inside
       * the overview scroll, so it stays reachable while reading. Returns nulls for historical
       * rounds and for a round without a report — nothing to act on or qualify there.
       */
      function overviewFooter(props, derived) {
        const { report, pull, selectedVersion, staleInfo, isCurrent, page } = derived;
        const t = props.t;
        const review = props.review;
        const onConclusion = page !== 'overview';
        if (report === null || report === undefined || isCurrent !== true) {
          return { actions: null, notice: null };
        }
        const link = typeof pull.url === 'string' && pull.url !== ''
          ? h(
              'a',
              {
                className: 'prr-btn prr-btn-sm',
                href: pull.url,
                target: '_blank',
                rel: 'noreferrer',
                style: { textDecoration: 'none', display: 'inline-flex', alignItems: 'center' },
              },
              t('openPlatform'),
            )
          : null;
        const selectedPublished = derived.selectedPublished === true;
        const publishLabel = props.publishBusy === true || review.publishing === true
          ? t('publishing')
          : (props.previewBusy === true
            ? t('previewLoading')
            : (selectedPublished ? t('appendComment') : t('publishComment')));
        const publishTitle = selectedPublished
          ? t(staleInfo !== null ? 'appendStaleHint' : 'appendCommentHint')
          : staleInfo !== null
            ? t('publishStaleHint')
            : undefined;
        const actions = h(
          'div',
          { className: 'prr-actions' },
          onConclusion === false || selectedVersion === null
            ? null
            : h(Btn, {
                label: publishLabel,
                primary: staleInfo === null,
                disabled: props.publishBusy === true || props.previewBusy === true
                  || review.publishing === true
                  || staleInfo !== null,
                title: publishTitle,
                onClick: props.onPublish,
              }),
          props.comment !== null && props.comment !== undefined && typeof props.comment.url === 'string' && props.comment.url !== ''
            ? h(
                'a',
                {
                  className: 'prr-btn prr-btn-sm',
                  href: props.comment.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  style: { textDecoration: 'none', display: 'inline-flex', alignItems: 'center' },
                },
                t('commentLink'),
              )
            : null,
          link,
        );
        const coverageMissing = (props.explainedCount ?? 0) < (props.totalFiles ?? 0);
        // One collapsible panel in the dock: the coverage line merges into the stale warning when
        // both apply, and the whole thing folds to a single summary row. The action button does not
        // repeat the count. The overview page carries state in its status bar instead, so notices
        // render only on the conclusion page.
        const notice = onConclusion === false
          ? null
          : (staleInfo !== null
              ? {
                  tone: 'warn',
                  summary: t('badgeConclusionStale'),
                  detail: staleDetailOf(staleInfo, coverageMissing === true, t),
                }
              : (coverageMissing === true
                  ? { tone: 'note', summary: t('coverageIncomplete'), detail: null }
                  : null));
        return { actions, notice };
      }

      return {
        inlineMarkdown, renderMarkdown, ConclusionBlock, FeedbackBlock, PublishedBlock,
        conclusionViewFromSnapshot, staleDetailOf, conclusionMetaLine, overviewFooter,
      };
    };
  },
});
