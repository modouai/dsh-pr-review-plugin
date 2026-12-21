// Package-local browser chunk. Registered by __ModuleLoader__.load and materialized on
// first require.async from client.js; it shares no scope with the entry.
window.__ModuleLoader__.load({
  id: '@modouai/dsh-pr-review',
  chunk: 'client.components.js',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Reusable chrome: top bar, round strip and version controls. */
    return function createComponents({ core }) {
      const {
        Btn, RefreshIcon, text, fill, formatStamp, shortSha, roundPillOf,
        roundStripStateOf, scrollRoundStrip, revealActiveRound,
      } = core;

      /** Field catalog for the settings dialog: order, type, options and i18n key. */
      const SETTINGS_FIELDS = {
        platform: { type: 'select', options: ['github', 'gitea', 'forgejo', 'gitlab', 'gitee', 'gitcode', 'atomgit', 'codeup'], label: 'setPlatform' },
        baseUrl: { type: 'text', label: 'setBaseUrl' },
        repo: { type: 'text', label: 'setRepo' },
        organizationId: { type: 'text', label: 'setOrganizationId' },
        projectId: { type: 'text', label: 'setProjectId' },
        pollSeconds: { type: 'number', min: 15, label: 'setPollSeconds' },
        autoReview: { type: 'boolean', label: 'setAutoReview' },
        autoAnalyze: { type: 'boolean', label: 'setAutoAnalyze' },
        autoAnalyzeMaxFiles: { type: 'number', min: 0, label: 'setAutoAnalyzeMaxFiles' },
        autoDiagram: { type: 'boolean', label: 'setAutoDiagram' },
        autoPublish: { type: 'boolean', label: 'setAutoPublish' },
        runTests: { type: 'boolean', label: 'setRunTests' },
        testCommand: { type: 'command', label: 'setTestCommand' },
        testTimeoutMs: { type: 'number', min: 1000, label: 'setTestTimeoutMs' },
        testOutputChars: { type: 'number', min: 1000, label: 'setTestOutputChars' },
        commentLanguage: { type: 'select', options: ['zh', 'en'], label: 'setCommentLanguage' },
        provider: { type: 'text', label: 'setProvider' },
        model: { type: 'text', label: 'setModel' },
        reasoningEffort: { type: 'select', options: ['off', 'low', 'high', 'max'], label: 'setReasoningEffort' },
        maxDiffCharsPerFile: { type: 'number', min: 1000, label: 'setMaxDiffCharsPerFile' },
        reviewCoverageRetries: { type: 'number', min: 0, max: 5, label: 'setReviewCoverageRetries' },
        reviewAgentMaxTokens: { type: 'number', min: 1000, label: 'setReviewAgentMaxTokens' },
        reviewAgentPreset: { type: 'text', label: 'setReviewAgentPreset' },
      };

      const SETTINGS_GROUPS = [
        { title: 'settingsGroupConnection', fields: ['platform', 'baseUrl', 'repo', 'organizationId', 'projectId'] },
        { title: 'settingsGroupReview', fields: ['pollSeconds', 'autoReview', 'autoAnalyze', 'autoAnalyzeMaxFiles', 'autoDiagram', 'autoPublish', 'runTests', 'testCommand', 'testTimeoutMs', 'testOutputChars', 'commentLanguage'] },
        { title: 'settingsGroupModel', fields: ['provider', 'model', 'reasoningEffort'] },
        { title: 'settingsGroupLimits', fields: ['maxDiffCharsPerFile', 'reviewCoverageRetries', 'reviewAgentMaxTokens', 'reviewAgentPreset'] },
      ];

      /** Fields editable in one scope; project scope keeps platform/repo read-only. */
      function settingsScopeFields(scope) {
        return SETTINGS_GROUPS.flatMap((group) => group.fields)
          .filter((field) => scope !== 'project' || (field !== 'platform' && field !== 'repo'));
      }

      /** Convert one scope's effective values into editable form state. */
      function settingsDraftFromValues(scope, values) {
        const source = values ?? {};
        const draft = {};
        for (const field of settingsScopeFields(scope)) {
          const meta = SETTINGS_FIELDS[field];
          const value = source[field];
          if (meta.type === 'boolean') draft[field] = value === true;
          else if (meta.type === 'command') draft[field] = Array.isArray(value) ? value.join('\n') : '';
          else draft[field] = value === undefined || value === null ? '' : String(value);
        }
        return draft;
      }

      /** Normalize one draft field to its wire value. */
      function parseSettingsDraftValue(field, raw) {
        const meta = SETTINGS_FIELDS[field];
        if (meta.type === 'boolean') return raw === true;
        if (meta.type === 'number') {
          if (typeof raw === 'number') return Number.isFinite(raw) ? raw : String(raw);
          const trimmed = String(raw ?? '').trim();
          if (trimmed === '') return String(raw ?? '');
          const value = Number(trimmed);
          return Number.isFinite(value) ? value : String(raw ?? '');
        }
        if (meta.type === 'command') {
          return String(raw ?? '').split('\n').filter((line) => line.trim() !== '');
        }
        return String(raw ?? '');
      }

      /** Diff a scope's draft against its effective values; only changed fields are sent. */
      function buildSettingsPatch(scope, draft, effective) {
        const patch = {};
        for (const field of settingsScopeFields(scope)) {
          const next = parseSettingsDraftValue(field, draft[field]);
          const current = parseSettingsDraftValue(
            field,
            SETTINGS_FIELDS[field].type === 'command'
              ? (Array.isArray(effective?.[field]) ? effective[field].join('\n') : '')
              : effective?.[field],
          );
          if (JSON.stringify(next) !== JSON.stringify(current)) patch[field] = next;
        }
        return patch;
      }

      /** Outline gear matching the refresh glyph's stroke weight (Lucide "settings"). */
      function SettingsIcon() {
        return h(
          'svg',
          { className: 'prr-icon', width: 14, height: 14, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
          h('path', {
            d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': 2,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          }),
          h('circle', { cx: 12, cy: 12, r: 3, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }),
        );
      }

      /**
       * Top-bar round strip: clickable status pills (reusing the round chip styling) with the
       * latest round tagged. Overflowing histories show edge arrows so the newest rounds are
       * discoverable; the selected pill is scrolled back into view on every change.
       */
      function RoundPills(props) {
        const {
          rounds,
          selectedRoundNumber,
          latestRoundNumber,
          latestText,
          latestTone,
          published,
          onSelect,
          t,
        } = props;
        const roundCount = Array.isArray(rounds) ? rounds.length : 0;
        const scrollRef = React.useRef(null);
        const [strip, setStrip] = React.useState({ overflow: false, atStart: true, atEnd: true });
        const syncStrip = React.useCallback(() => {
          const next = roundStripStateOf(scrollRef.current);
          // Scroll fires per frame: keep the same object when nothing changed to avoid churn.
          setStrip((current) => (
            current.overflow === next.overflow
              && current.atStart === next.atStart
              && current.atEnd === next.atEnd
              ? current
              : next
          ));
        }, []);

        // Re-measure when the number of pills, a pill's text or the available width changes.
        React.useEffect(() => {
          const scroller = scrollRef.current;
          syncStrip();
          if (scroller === null) return undefined;
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncStrip) : null;
          if (observer !== null) observer.observe(scroller);
          return () => {
            if (observer !== null) observer.disconnect();
          };
        }, [syncStrip, rounds, latestText]);

        // Keep the selected pill (the latest by default) visible after a switch or a new round.
        React.useEffect(() => {
          revealActiveRound(scrollRef.current);
          syncStrip();
        }, [selectedRoundNumber, roundCount, syncStrip]);

        if (roundCount === 0) return null;
        const pills = rounds.map((round) =>
          roundPillOf(round, latestRoundNumber, latestText, latestTone, published, t));
        const scrollButton = (side, label) =>
          h(
            'button',
            {
              type: 'button',
              className: 'prr-roundscroll',
              'data-side': side,
              'aria-label': label,
              title: label,
              tabIndex: strip.overflow ? 0 : -1,
              disabled: strip.overflow !== true || (side === 'prev' ? strip.atStart : strip.atEnd),
              onClick: () => {
                scrollRoundStrip(scrollRef.current, side === 'prev' ? -1 : 1);
              },
            },
            h(ChevronIcon, { direction: side }),
          );
        return h(
          'div',
          {
            className: 'prr-roundpills',
            'data-overflow': strip.overflow ? 'true' : 'false',
            'data-at-start': strip.atStart ? 'true' : 'false',
            'data-at-end': strip.atEnd ? 'true' : 'false',
          },
          scrollButton('prev', t('roundScrollPrev')),
          h(
            'div',
            {
              className: 'prr-roundpills-scroll',
              role: 'tablist',
              'aria-label': t('roundTabsLabel'),
              ref: scrollRef,
              onScroll: syncStrip,
            },
            pills.map((pill) =>
              h(
                'button',
                {
                  key: pill.round,
                  type: 'button',
                  role: 'tab',
                  className: 'prr-round prr-roundpill',
                  'data-tone': pill.tone,
                  'data-active': selectedRoundNumber === pill.round ? 'true' : 'false',
                  title: pill.text,
                  onClick: () => onSelect(pill.round),
                },
                pill.text,
                pill.unpublished
                  ? h(
                      'span',
                      {
                        className: 'prr-roundtab-tag prr-roundtag-unpublished',
                        title: t('unpublishedHint'),
                      },
                      t('unpublishedTag'),
                    )
                  : null,
                pill.isLatest
                  ? h('span', { className: 'prr-roundtab-tag' }, t('roundLatestTag'))
                  : null,
              ),
            ),
          ),
          scrollButton('next', t('roundScrollNext')),
        );
      }

      /** Inline chevron for the round-strip arrows (no icon library in the project). */
      function ChevronIcon(props) {
        return h(
          'svg',
          {
            className: 'prr-roundscroll-icon',
            width: 12,
            height: 12,
            viewBox: '0 0 16 16',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          h('path', {
            d: props.direction === 'prev' ? 'M9.8 3.5 5.3 8l4.5 4.5' : 'M6.2 3.5 10.7 8l-4.5 4.5',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': 1.8,
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          }),
        );
      }

      /** Metadata line for a historical round: commit hash, start and finish. */
      function RoundMeta(props) {
        const { round, t } = props;
        const started = formatStamp(round?.startedAt);
        const finished = formatStamp(round?.finishedAt);
        return h(
          'div',
          { className: 'prr-roundmeta' },
          h('span', null, fill(t('roundMetaRound'), { round: round?.round ?? 1 })),
          h('code', null, fill(t('roundMetaHead'), { sha: shortSha(round?.headSha) })),
          started === '' ? null : h('span', null, fill(t('roundMetaStarted'), { time: started })),
          finished === '' ? null : h('span', null, fill(t('roundMetaFinished'), { time: finished })),
        );
      }

      /** Workspace comparison: the baseline findings vs this round (review-delta spec v7). */
      function DeltaBlock(props) {
        const { delta, t } = props;
        if (delta === null || delta === undefined) return null;
        const resolved = Array.isArray(delta.resolved) ? delta.resolved : [];
        const stillOpen = Array.isArray(delta.stillOpen) ? delta.stillOpen : [];
        const undetermined = Array.isArray(delta.undetermined) ? delta.undetermined : [];
        const newFindings = Array.isArray(delta.newFindings) ? delta.newFindings : [];
        const describe = (item) => `${text(item?.file) === '' ? '' : `${item.file} — `}${text(item?.problem)}`;
        return h(
          'div',
          null,
          h('div', { className: 'prr-h2' }, t('deltaTitle')),
          h(
            'div',
            { className: 'prr-card' },
            h(
              'div',
              { className: 'prr-subtle' },
              [
                `${fill(t('deltaBaseline'), { round: String(delta.baselineRound ?? '?') })}：${t('deltaResolved')} ${resolved.length} · ${t('deltaStillOpen')} ${stillOpen.length}`,
                undetermined.length > 0 ? ` · ${t('deltaUnjudged')} ${undetermined.length}` : '',
                newFindings.length > 0 ? ` · ${t('deltaNewFindings')} ${newFindings.length}` : '',
              ].join(''),
            ),
            resolved.length === 0
              ? null
              : h(
                  'ul',
                  { className: 'prr-delta-list' },
                  resolved.map((item, index) =>
                    h('li', { key: `r-${index}` }, `${t('deltaResolved')}：${describe(item)}`),
                  ),
                ),
            stillOpen.length === 0
              ? null
              : h(
                  'ul',
                  { className: 'prr-delta-list' },
                  stillOpen.map((item, index) =>
                    h('li', { key: `s-${index}` }, `${t('deltaStillOpen')}：${describe(item)}`),
                  ),
                ),
            undetermined.length === 0
              ? null
              : h(
                  'ul',
                  { className: 'prr-delta-list' },
                  undetermined.map((item, index) =>
                    h('li', { key: `u-${index}` }, `${describe(item)}（${t('deltaUnjudged')}）`),
                  ),
                ),
            newFindings.length === 0
              ? null
              : h(
                  'ul',
                  { className: 'prr-delta-list' },
                  newFindings.map((item, index) =>
                    h('li', { key: `n-${index}` }, `${t('deltaNewFindings')}：${describe(item)}`),
                  ),
                ),
          ),
        );
      }

      /** Detail header row: the pane title plus an optional trailing control (narrow toggle). */
      function DetailHeader(props) {
        const { t, extra } = props;
        return h(
          'div',
          { className: 'prr-detail-head' },
          h('span', { className: 'prr-detail-title' }, t('detailTitle')),
          h('span', { className: 'prr-spacer' }),
          extra === undefined ? null : extra,
        );
      }

      /**
       * Top bar: PR picker, clickable round pills, and the list/review/close actions.
       * The repository meta line was removed; the refresh tooltip still shows the last poll.
       */
      function TopBar(props) {
        const {
          t,
          prNumber,
          pullOptions,
          onSelectPr,
          prSelectDisabled,
          showRounds,
          rounds,
          selectedRoundNumber,
          latestRoundNumber,
          latestRoundText,
          latestRoundTone,
          onSelectRound,
          published,
          listBusy,
          lastPoll,
          onRefresh,
          showReview,
          reviewLabel,
          reviewHint,
          reviewDisabled,
          onReview,
          onSettings,
          onClose,
          showTitle,
        } = props;
        return h(
          'div',
          { className: 'prr-top' },
          typeof onSettings === 'function'
            ? h(Btn, {
                icon: h(SettingsIcon),
                iconOnly: true,
                ariaLabel: t('settings'),
                title: t('settings'),
                small: true,
                onClick: onSettings,
              })
            : null,
          showTitle === false ? null : h('span', { className: 'prr-title' }, t('title')),
          h(
            'select',
            {
              className: 'prr-select',
              value: prNumber === null || prNumber === undefined ? '' : String(prNumber),
              disabled: prSelectDisabled === true,
              onChange: (event) => {
                const next = Number(event.target.value);
                onSelectPr(Number.isFinite(next) && next > 0 ? next : null);
              },
            },
            pullOptions,
          ),
          h(Btn, {
            icon: h(RefreshIcon),
            iconOnly: true,
            ariaLabel: listBusy ? t('refreshing') : t('refresh'),
            title: t('refreshHint').replace('{time}', lastPoll ?? ''),
            small: true,
            busy: listBusy === true,
            disabled: listBusy === true,
            onClick: onRefresh,
          }),
          showRounds === true
            ? h(RoundPills, {
                rounds,
                selectedRoundNumber,
                latestRoundNumber,
                latestText: latestRoundText,
                latestTone: latestRoundTone,
                published,
                onSelect: onSelectRound,
                t,
              })
            : null,
          h('span', { className: 'prr-spacer' }),
          showReview === false
            ? null
            : h(Btn, {
                label: reviewLabel,
                title: reviewHint,
                primary: true,
                small: true,
                disabled: reviewDisabled === true,
                onClick: onReview,
              }),
          typeof onClose === 'function'
            ? h(Btn, { label: t('overlayClose'), small: true, onClick: onClose })
            : null,
        );
      }

      function SettingsModal(props) {
        const { t, data, busy, error, onSave, onCancel } = props;
        const [scope, setScope] = React.useState(data?.project ? 'project' : 'global');
        const [drafts, setDrafts] = React.useState(() => ({
          project: data?.project ? settingsDraftFromValues('project', data.project.effective) : {},
          global: settingsDraftFromValues('global', data?.global?.effective ?? {}),
        }));
        React.useEffect(() => {
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
          const onKeyDown = (event) => {
            if (event.key === 'Escape' && !(busy === true && data !== null && data !== undefined)) onCancel();
          };
          window.addEventListener('keydown', onKeyDown);
          return () => window.removeEventListener('keydown', onKeyDown);
        }, [busy, data, onCancel]);
        if (data === null || data === undefined) {
          return h(
            'div',
            { className: 'prr-modal-backdrop', onClick: onCancel },
            h(
              'div',
              { className: 'prr-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('settings'), onClick: (event) => event.stopPropagation() },
              h(
                'div',
                { className: 'prr-modal-head' },
                h('span', { className: 'prr-modal-title' }, t('settings')),
                h('button', { type: 'button', className: 'prr-float-close', title: t('close'), 'aria-label': t('close'), onClick: onCancel }, '✕'),
              ),
              h(
                'div',
                { className: 'prr-modal-body' },
                error !== '' && error !== undefined && error !== null
                  ? h('div', { className: 'prr-modal-error' }, error)
                  : h('div', { className: 'prr-modal-note' }, t('settingsLoading')),
              ),
            ),
          );
        }
        const locked = busy === true;
        const effective = scope === 'project'
          ? (data.project?.effective ?? {})
          : (data.global?.effective ?? {});
        const draft = drafts[scope] ?? {};
        const fields = settingsScopeFields(scope);
        const visibleGroups = SETTINGS_GROUPS.map((group) => ({
          title: group.title,
          fields: group.fields.filter((field) => fields.includes(field)),
        })).filter((group) => group.fields.length > 0);
        const updateField = (field, value) => {
          setDrafts((current) => ({
            ...current,
            [scope]: { ...(current[scope] ?? {}), [field]: value },
          }));
        };
        const renderField = (field) => {
          const meta = SETTINGS_FIELDS[field];
          const label = t(meta.label);
          const value = draft[field];
          if (meta.type === 'boolean') {
            return h(
              'label',
              { key: field, className: 'prr-settings-check' },
              h('input', {
                type: 'checkbox',
                'data-field': field,
                checked: value === true,
                disabled: busy === true,
                onChange: (event) => updateField(field, event.target.checked === true),
              }),
              h('span', null, label),
            );
          }
          if (meta.type === 'select') {
            return h(
              'label',
              { key: field, className: 'prr-settings-row' },
              h('span', { className: 'prr-settings-label' }, label),
              h(
                'select',
                {
                  className: 'prr-settings-input',
                  'data-field': field,
                  value: value ?? '',
                  disabled: busy === true,
                  onChange: (event) => updateField(field, event.target.value),
                },
                meta.options.map((option) => h('option', { key: option, value: option }, option)),
              ),
            );
          }
          if (meta.type === 'command') {
            return h(
              'label',
              { key: field, className: 'prr-settings-row' },
              h('span', { className: 'prr-settings-label' }, label),
              h('textarea', {
                className: 'prr-settings-input prr-settings-textarea',
                'data-field': field,
                rows: 2,
                value: value ?? '',
                disabled: busy === true,
                onChange: (event) => updateField(field, event.target.value),
              }),
            );
          }
          return h(
            'label',
            { key: field, className: 'prr-settings-row' },
            h('span', { className: 'prr-settings-label' }, label),
            h('input', {
              className: 'prr-settings-input',
              'data-field': field,
              type: meta.type === 'number' ? 'number' : 'text',
              min: meta.type === 'number' ? meta.min : undefined,
              max: meta.type === 'number' ? meta.max : undefined,
              value: value ?? '',
              placeholder: field === 'baseUrl' && scope === 'project' ? t('settingsBaseUrlPlaceholder') : undefined,
              disabled: busy === true,
              onChange: (event) => updateField(field, event.target.value),
            }),
          );
        };
        const projectReadonly = scope === 'project' && data.project !== null && data.project !== undefined
          ? h(
              'div',
              { className: 'prr-settings-readonly' },
              h('div', { className: 'prr-settings-label' }, t('setPlatform')),
              h('div', null, data.project.platform),
              h('div', { className: 'prr-settings-label' }, t('setRepo')),
              h('div', null, data.project.repo),
              h('div', { className: 'prr-settings-hint' }, t('settingsRepoReadonly')),
            )
          : null;
        const canSave = busy !== true;
        return h(
          'div',
          { className: 'prr-modal-backdrop', onClick: (event) => { if (!locked) onCancel(); } },
          h(
            'div',
            { className: 'prr-modal prr-settings-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('settings'), onClick: (event) => event.stopPropagation() },
            h(
              'div',
              { className: 'prr-modal-head' },
              h('span', { className: 'prr-modal-title' }, t('settings')),
              h('button', {
                type: 'button',
                className: 'prr-float-close',
                title: t('close'),
                'aria-label': t('close'),
                disabled: locked,
                onClick: () => { if (!locked) onCancel(); },
              }, '✕'),
            ),
            h(
              'div',
              { className: 'prr-settings-tabs', role: 'tablist' },
              data.project !== null && data.project !== undefined
                ? h('button', {
                    type: 'button',
                    role: 'tab',
                    className: 'prr-settings-tab',
                    'data-active': scope === 'project' ? 'true' : 'false',
                    'aria-selected': scope === 'project' ? 'true' : 'false',
                    tabIndex: 0,
                    onClick: () => setScope('project'),
                  }, fill(t('settingsProjectTabRepo'), { repo: data.project.repo }))
                : null,
              h('button', {
                type: 'button',
                role: 'tab',
                className: 'prr-settings-tab',
                'data-active': scope === 'global' ? 'true' : 'false',
                'aria-selected': scope === 'global' ? 'true' : 'false',
                tabIndex: 0,
                onClick: () => setScope('global'),
              }, t('settingsGlobalTab')),
            ),
            h(
              'div',
              { className: 'prr-modal-body' },
              h('div', { className: 'prr-modal-note' }, scope === 'project' ? '' : t('settingsGlobalHint')),
              projectReadonly,
              visibleGroups.map((group) => h(
                'div',
                { key: group.title, className: 'prr-settings-section' },
                h('div', { className: 'prr-settings-section-title' }, t(group.title)),
                ...group.fields
                  .filter((field) => !(field === 'platform' && scope === 'project') && !(field === 'repo' && scope === 'project'))
                  .map(renderField),
              )),
            ),
            error !== '' && error !== undefined && error !== null
              ? h('div', { className: 'prr-modal-error' }, error)
              : null,
            h(
              'div',
              { className: 'prr-modal-foot' },
              h(Btn, { label: t('settingsCancel'), small: true, disabled: locked, onClick: onCancel }),
              h(Btn, {
                label: t('settingsSave'),
                primary: true,
                small: true,
                busy: busy === true,
                disabled: !canSave,
                onClick: () => onSave(scope, buildSettingsPatch(scope, draft, effective)),
              }),
            ),
          ),
        );
      }

      return {
        DetailHeader, TopBar, RoundPills, RoundMeta, DeltaBlock,
        SettingsModal, SettingsIcon, SETTINGS_FIELDS, SETTINGS_GROUPS,
        settingsDraftFromValues, buildSettingsPatch,
      };
    };
  },
});
