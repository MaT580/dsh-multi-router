/* dsh-multi-router desktop settings panel (client half). */
window.__ModuleLoader__.load({
  id: 'dsh-multi-router',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;
    const API = '/dsh-multi-router/api';
    // Bundle package name and Loader row id (deploy-live rewrites both for aliased deployments).
    const PACKAGE_NAME = 'dsh-multi-router';
    const ROW_ID = 'dsh-multi-router';

    const TASK_TYPES = ['default', 'coding', 'ppt', 'data', 'summary', 'writing', 'reasoning', 'multimodal', 'simple'];
    const TASK_LABELS = {
      default: '通用', coding: '编程 / 调试 / 重构', ppt: 'PPT / 演示 / 文档', data: '数据分析',
      summary: '总结 / 摘要', writing: '写作 / 文案', reasoning: '重度推理', multimodal: '多模态', simple: '简单任务',
    };
    const WEIGHT_KEYS = ['quality', 'speed', 'cost', 'context', 'specialty'];
    const WEIGHT_LABELS = {
      quality: '质量优先级', speed: '速度优先级', cost: '成本优先级', context: '长上下文', specialty: '专项能力',
    };
    const FALLBACK_CODES = ['RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'SERVER', 'EMPTY_RESPONSE', 'QUOTA', 'AUTH', 'MISSING_CREDENTIAL'];
    const KIND_OPTIONS = [['builtin', '内置模型（沿用 DSH 已配置的 provider）'], ['openai', 'OpenAI 兼容官方接口（填端点 + 密钥引用）']];
    const KIND_HINTS = {
      builtin: '沿用 DSH 已有 provider（如 deepseek-official）与上游模型 id。不要把 provider 填成 dsh-multi-router —— 那是插件自己的路由名，会被当成「找不到模型」。像 GLM 这样的厂商官方接口，请选「OpenAI 兼容官方接口」。',
      openai: '插件直连 OpenAI 兼容端点。智谱官方填 https://open.bigmodel.cn/api/paas/v4；密钥只按 apiKeyRef 从 DSH credentials 读取，主智能体与子智能体共用同一份。',
    };
    const BUILTIN_TASK_CLASSES = ['short', 'reasoning', 'frontend', 'retrieval'];
    const TASK_CLASS_HINTS = {
      short: '短任务 / 摘要 / 快问快答',
      reasoning: '长推理 / 代码 / 方案',
      frontend: '前端 / 页面 / 样式',
      retrieval: '检索 / 资料 / 引用',
    };
    const SCALING_ACTION_LABELS = { expand: '扩容', hold: '保持', shrink: '缩容' };
    const PANEL_TABS = [['models', '模型与密钥'], ['routing', '路由策略'], ['agents', '子智能体'], ['monitor', '运行监控']];

    const CSS = `
.dmr-page{display:flex;flex-direction:column;gap:12px;max-width:1180px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55}
.dmr-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.dmr-head h3{margin:0;font-size:18px;font-weight:600}
.dmr-dim{color:var(--dsw-alias-label-tertiary);font-size:12px}
.dmr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.dmr-strong{font-weight:600}
.dmr-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}
.dmr-stack{display:flex;flex-direction:column;gap:12px}
.dmr-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l2);padding-bottom:8px}
.dmr-tab{appearance:none;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-tertiary);padding:6px 12px;border-radius:8px;cursor:pointer;font-size:13px}
.dmr-tab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dmr-tab-active{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary);font-weight:600}
.dmr-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3);padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.dmr-card-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.dmr-card-title{margin:0;font-size:14px;font-weight:600}
.dmr-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dmr-grow{flex:1;min-width:160px}
.dmr-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer;white-space:nowrap}
.dmr-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.dmr-btn:disabled{opacity:.5;cursor:not-allowed}
.dmr-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-layer-1,#fff)}
.dmr-btn-danger{color:#c62828;border-color:rgba(198,40,40,.35)}
.dmr-input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 8px;font-size:12px;outline:none;font-family:inherit}
.dmr-input:focus{border-color:var(--dsw-alias-brand-primary)}
textarea.dmr-input{min-height:60px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
select.dmr-input{min-height:28px}
.dmr-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.dmr-field-label{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dmr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.dmr-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.dmr-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none}
.dmr-check input{margin:0}
.dmr-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dmr-tag{display:inline-block;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 7px;font-size:11px;color:var(--dsw-alias-label-tertiary);margin:2px 3px 2px 0}
.dmr-ok{color:#15803d;font-weight:600;font-size:12px}
.dmr-bad{color:#b91c1c;font-weight:600;font-size:12px}
.dmr-banner{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 12px;font-size:12px;background:var(--dsw-alias-bg-layer-2)}
.dmr-banner-error{border-color:rgba(185,28,28,.5);color:#b91c1c}
.dmr-banner-ok{border-color:var(--dsw-alias-brand-primary)}
.dmr-table-wrap{overflow-x:auto}
.dmr-table{width:100%;border-collapse:collapse;font-size:12px}
.dmr-table th{text-align:left;color:var(--dsw-alias-label-tertiary);font-weight:500;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);white-space:nowrap}
.dmr-table td{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);vertical-align:top}
.dmr-table tr:last-child td{border-bottom:none}
.dmr-slider-row{display:grid;grid-template-columns:110px 1fr 48px;align-items:center;gap:10px}
.dmr-slider-label{font-size:12px}
.dmr-slider-value{font-size:12px;text-align:right;font-variant-numeric:tabular-nums}
.dmr-range{width:100%;accent-color:var(--dsw-alias-brand-primary)}
.dmr-preset{display:flex;flex-direction:column;gap:4px;max-width:260px}
.dmr-chain-list{display:flex;flex-direction:column;gap:6px}
.dmr-chain-row{display:flex;align-items:center;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;background:var(--dsw-alias-bg-layer-2);flex-wrap:wrap}
.dmr-chain-row.dmr-dragging{opacity:.5}
.dmr-drag-handle{cursor:grab;color:var(--dsw-alias-label-tertiary);font-size:14px}
.dmr-chain-idx{min-width:18px;color:var(--dsw-alias-label-tertiary);font-size:12px}
.dmr-decision-list{max-height:380px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;font-size:12px;display:flex;flex-direction:column;gap:4px}
.dmr-decision{padding:3px 0;border-bottom:1px dashed var(--dsw-alias-border-l2)}
.dmr-decision:last-child{border-bottom:none}
.dmr-stat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}
.dmr-stat{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
.dmr-stat-label{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dmr-stat-value{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}
.dmr-form-box{border:1px dashed var(--dsw-alias-brand-primary);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:10px}
.dmr-fold{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.dmr-fold>summary{cursor:pointer;padding:10px 14px;font-size:13px;font-weight:600;list-style:none;display:flex;align-items:center;gap:8px;user-select:none}
.dmr-fold>summary::-webkit-details-marker{display:none}
.dmr-fold>summary::before{content:'▸';font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dmr-fold[open]>summary::before{content:'▾'}
.dmr-fold-body{padding:0 12px 12px}
.dmr-key-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
.dmr-key-row-main{flex:1;min-width:200px}
.dmr-key-input{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:1;min-width:240px}
`;

    function Btn(props) {
      const cls = 'dmr-btn' + (props.kind === 'primary' ? ' dmr-btn-primary' : props.kind === 'danger' ? ' dmr-btn-danger' : '');
      return h('button', { type: props.type || 'button', className: cls, onClick: props.onClick, disabled: Boolean(props.disabled), title: props.title }, props.children);
    }
    function Card(props) {
      return h('div', { className: 'dmr-card' },
        props.title ? h('div', { className: 'dmr-card-head' }, h('h4', { className: 'dmr-card-title' }, props.title), props.right || null) : null,
        props.children);
    }
    function Field(props) {
      return h('label', { className: 'dmr-field', style: props.style },
        h('span', { className: 'dmr-field-label' }, props.label),
        props.children,
        props.hint ? h('span', { className: 'dmr-hint' }, props.hint) : null);
    }
    function TextInput(props) {
      const rest = Object.assign({}, props);
      delete rest.value; delete rest.onChange;
      return h('input', Object.assign({ className: 'dmr-input', value: props.value == null ? '' : props.value, onChange: e => props.onChange(e.target.value) }, rest));
    }
    function NumInput(props) {
      const [text, setText] = useState(props.value == null ? '' : String(props.value));
      useEffect(() => { setText(props.value == null ? '' : String(props.value)); }, [props.value]);
      const commit = () => {
        let n = text.trim() === '' ? 0 : Number(text);
        if (!Number.isFinite(n)) n = 0;
        if (props.min != null && n < props.min) n = props.min;
        if (props.max != null && n > props.max) n = props.max;
        setText(String(n));
        if (String(props.value == null ? '' : props.value) !== String(n)) props.onChange(n);
      };
      return h('input', {
        className: 'dmr-input', type: 'number', value: text, min: props.min, max: props.max, step: props.step,
        onChange: e => {
          const raw = e.target.value;
          setText(raw);
          if (/^-?\d+(\.\d+)?$/.test(raw)) {
            const n = Number(raw);
            if (Number.isFinite(n)) props.onChange(n);
          }
        },
        onBlur: commit,
      });
    }
    function Chk(props) {
      return h('label', { className: 'dmr-check' },
        h('input', { type: 'checkbox', checked: Boolean(props.checked), disabled: Boolean(props.disabled), onChange: e => props.onChange(e.target.checked) }),
        h('span', null, props.children));
    }
    function Select(props) {
      return h('select', { className: 'dmr-input', value: props.value == null ? '' : props.value, onChange: e => props.onChange(e.target.value), disabled: Boolean(props.disabled) },
        (props.options || []).map(o => h('option', { key: String(o[0]), value: o[0] }, o[1])));
    }
    function apiLabelForModel(m) {
      if (!m) return 'API';
      if (m.apiLabel) return m.apiLabel;
      let host = '';
      if (m.kind === 'openai') {
        try { host = new URL(String(m.baseUrl || '')).hostname.toLowerCase(); } catch (e) { host = ''; }
      }
      if (host === 'dashscope.aliyuncs.com' || /\.aliyuncs\.com$/.test(host)) return '阿里云';
      if (host === 'api.moonshot.cn' || /\.moonshot\.cn$/.test(host)) return 'Moonshot';
      if (host === 'open.bigmodel.cn' || /\.bigmodel\.cn$/.test(host)) return '智谱';
      if (host === 'api.deepseek.com' || /\.deepseek\.com$/.test(host)) return '官方';
      if (host === 'api.openai.com') return 'OpenAI';
      if (host) return host;
      if (m.kind !== 'openai' && m.provider === 'deepseek-official') return '官方';
      return m.provider || 'API';
    }
    function normalizeModelKey(value) {
      const text = String(value == null ? '' : value).toLowerCase().replace(/[（(][^（）()]*[)）]/g, '');
      return text.replace(/[^a-z0-9]+/g, '');
    }
    function cleanModelName(name) {
      return String(name == null ? '' : name).trim()
        .replace(/\s*[（(][^（）()]*(official|官方|aliyun|dashscope|阿里云|moonshot|kimi|bigmodel|zhipu|智谱|\bapi\b|\bcn\b|global)[^（）()]*[)）]\s*$/i, '')
        .trim();
    }
    function isModelSelectable(m) {
      return Boolean(m) && !(m.catalogOnly === true && m.enabled === false);
    }
    // API discovery entries are selectable only when their route is currently
    // callable. Models from the manual registry remain selectable as before.
    function selectableModels(models) {
      return (models || []).filter(isModelSelectable);
    }
    function modelAliasKeys(m) {
      const keys = new Set();
      const values = [m.name, m.upstreamModel, m.model];
      if (!m.catalogOnly) values.push(m.id);
      for (const value of values) {
        const key = normalizeModelKey(value);
        if (key && key.length >= 4) keys.add(key);
      }
      const cleaned = cleanModelName(m.name);
      if (cleaned && cleaned !== m.name) {
        const key = normalizeModelKey(cleaned);
        if (key && key.length >= 4) keys.add(key);
      }
      return Array.from(keys);
    }
    function chooseGroupBaseName(list) {
      const manual = list.filter(m => !m.catalogOnly);
      const names = manual.map(m => cleanModelName(m.name)).filter(Boolean)
        .concat(manual.map(m => m.name).filter(Boolean))
        .concat(list.map(m => cleanModelName(m.name)).filter(Boolean))
        .concat(list.map(m => m.name).filter(Boolean));
      return names.find(name => !/[（(]/.test(name)) || names[0] || (list[0] && list[0].id) || '';
    }
    // The same model sold through multiple APIs is shown once per API, with
    // the interface name appended: "DeepSeek V4 Pro（官方）" / "（阿里云）".
    function modelLabelMap(models) {
      const available = selectableModels(models);
      const parent = available.map((_, i) => i);
      const find = i => {
        let x = i;
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
      };
      const union = (a, b) => {
        const ra = find(a); const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
      };
      const owner = new Map();
      available.forEach((m, i) => {
        for (const key of modelAliasKeys(m)) {
          if (owner.has(key)) union(i, owner.get(key));
          else owner.set(key, i);
        }
      });
      const groups = new Map();
      available.forEach((m, i) => {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(m);
      });
      const labels = new Map();
      for (const group of groups.values()) {
        const apiLabels = Array.from(new Set(group.map(apiLabelForModel)));
        if (apiLabels.length < 2) continue;
        const base = chooseGroupBaseName(group);
        for (const m of group) labels.set(m.id, base + '（' + apiLabelForModel(m) + '）');
      }
      return labels;
    }
    function modelLabel(m, labels) {
      if (!m) return '';
      return (labels && labels.get(m.id)) || m.name || m.id;
    }
    function modelForCatalogRoute(api, modelId, models) {
      const baseUrl = String(api.baseUrl || '').replace(/\/+$/, '');
      for (const m of models || []) {
        if (!m) continue;
        if (api.kind === 'openai') {
          if (m.kind !== 'openai') continue;
          if (String(m.baseUrl || '').replace(/\/+$/, '') !== baseUrl) continue;
          if ((m.upstreamModel || m.model) === modelId) return m;
        } else {
          if (m.kind === 'openai') continue;
          if (m.provider !== api.provider) continue;
          if ((m.model || m.id) === modelId) return m;
        }
      }
      return null;
    }
    function groupCatalogModelList(apis, models, labels) {
      const groups = new Map();
      for (const api of apis || []) {
        for (const item of (api.models || [])) {
          if (!item || !item.model) continue;
          const entry = modelForCatalogRoute(api, item.model, models);
          const base = entry ? modelLabel(entry, labels) : item.model;
          const key = normalizeModelKey(cleanModelName(base)) || item.model;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push({ api, model: item.model, base, display: base });
        }
      }
      for (const group of groups.values()) {
        const apiLabels = Array.from(new Set(group.map(x => x.api.label || x.api.id)));
        if (apiLabels.length < 2) continue;
        for (const x of group) {
          const label = x.api.label || x.api.id;
          const suffix = '（' + label + '）';
          if (!x.base.endsWith(suffix)) x.display = x.base + suffix;
        }
      }
      return Array.from(groups.values()).sort((a, b) => String(a[0].display).localeCompare(String(b[0].display)));
    }
    function modelOptions(models, opts) {
      const o = opts || {};
      const out = [];
      if (o.empty) out.push(['', '（未设置）']);
      if (o.passthrough) out.push(['__passthrough__', '不接管（沿用 DSH 当前模型）']);
      const available = selectableModels(models);
      const labels = modelLabelMap(available);
      for (const m of available) out.push([m.id, modelLabel(m, labels)]);
      return out;
    }
    const splitList = text => String(text == null ? '' : text).split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
    const toNum = (value, fallback) => { const n = Number(value); return Number.isFinite(n) ? n : fallback; };
    const cloneJson = value => JSON.parse(JSON.stringify(value));
    const mapById = models => { const out = {}; for (const m of models || []) out[m.id] = m; return out; };
    const formatTime = ms => { try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return String(ms); } };
    const fmtCost = v => { const n = Number(v || 0); return n === 0 ? '¥0' : '¥' + (n < 0.01 ? n.toFixed(5) : n.toFixed(4)); };
    const pct = v => v == null ? '—' : Math.round(Number(v) * 100) + '%';
    // Keeps a local draft unless the *server* value for this slice actually
    // changed; unrelated POSTs/refreshes no longer wipe unsaved edits.
    function useSyncedDraft(depKey, makeDraft) {
      const [draft, setDraft] = useState(makeDraft);
      const lastKey = useRef(depKey);
      useEffect(() => {
        if (lastKey.current !== depKey) {
          lastKey.current = depKey;
          setDraft(makeDraft());
        }
      }, [depKey]);
      return [draft, setDraft];
    }

    function Fold({ title, open, children }) {
      return h('details', { className: 'dmr-fold', open: open ? true : undefined },
        h('summary', null, title),
        h('div', { className: 'dmr-fold-body' }, children));
    }

    /* ------------------------------------------------ Secret manager */
    function SecretManager({ data, post, busy }) {
      const allModels = (data.config && data.config.models) || [];
      const secrets = data.secrets || {};
      const groups = useMemo(() => {
        const map = new Map();
        for (const m of allModels) {
          if (!m || m.kind !== 'openai' || !m.apiKeyRef) continue;
          if (!map.has(m.apiKeyRef)) map.set(m.apiKeyRef, { ref: m.apiKeyRef, total: 0, manual: [] });
          const g = map.get(m.apiKeyRef);
          g.total += 1;
          if (!m.catalogOnly) g.manual.push(m.name || m.id);
        }
        return Array.from(map.values());
      }, [allModels]);
      const [editing, setEditing] = useState('');
      const [draft, setDraft] = useState('');
      const save = async ref => {
        if (!draft.trim()) return;
        const res = await post('/secret', { ref, value: draft.trim() }, '密钥已更新：' + ref + '，引用它的模型与子智能体立即生效');
        if (res) { setEditing(''); setDraft(''); }
      };
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: 'API 密钥（改一次，主智能体与子智能体全部生效）', right: h('span', { className: 'dmr-dim' }, '仅写入 DSH credentials，不进入仓库') },
          h('div', { className: 'dmr-hint' }, '密钥按引用名（apiKeyRef）统一保存。同一个引用被哪些模型使用，改这一处就全部更新；子智能体与主智能体读取的是同一份凭据。'),
          groups.length === 0 ? h('div', { className: 'dmr-dim' }, '当前没有使用密钥的 OpenAI 兼容模型。') : null,
          groups.map(g => {
            const info = secrets[g.ref] || {};
            const used = g.manual.length
              ? g.manual.slice(0, 4).join('、') + (g.manual.length > 4 ? ' 等' : '')
              : '自动发现的模型';
            return h('div', { key: g.ref, className: 'dmr-key-row' },
              h('div', { className: 'dmr-key-row-main' },
                h('div', { className: 'dmr-mono dmr-strong' }, g.ref),
                h('div', { className: 'dmr-dim' }, '用于 ' + used + ' · 共 ' + g.total + ' 个模型' + (info.configured ? ' · 已配置' : ' · 未配置'))),
              editing === g.ref
                ? h('div', { className: 'dmr-key-input' },
                    h(TextInput, { type: 'password', value: draft, placeholder: '粘贴新的密钥值（不回显）', onChange: v => setDraft(v) }),
                    h(Btn, { kind: 'primary', onClick: () => save(g.ref), disabled: Boolean(busy) }, '保存'),
                    h(Btn, { onClick: () => { setEditing(''); setDraft(''); } }, '取消'))
                : h(Btn, { onClick: () => { setEditing(g.ref); setDraft(''); }, disabled: Boolean(busy) }, '更换密钥'));
          })));
    }

    /* ------------------------------------------------ Models tab */
    function ModelsTab({ data, post, busy, reload }) {
      const allModels = data.config.models || [];
      const models = allModels.filter(m => !m.catalogOnly);
      const labels = useMemo(() => modelLabelMap(allModels), [allModels]);
      const catalogInfo = data.apiCatalog || { generatedAt: null, apis: [], job: null };
      const apiList = catalogInfo.apis || [];
      const catalogGroups = groupCatalogModelList(apiList, allModels, labels);
      const health = data.health || {};
      const secrets = data.secrets || {};
      const [form, setForm] = useState(null);
      const [formError, setFormError] = useState('');
      const [pendingDelete, setPendingDelete] = useState('');
      const [testPrompt, setTestPrompt] = useState('');
      const [catalogJob, setCatalogJob] = useState(catalogInfo.job || null);
      const [catalogBusy, setCatalogBusy] = useState(false);
      const [catalogError, setCatalogError] = useState('');
      const catalogAuto = useRef(false);
      const catalogMounted = useRef(true);
      useEffect(() => {
        catalogMounted.current = true;
        return () => { catalogMounted.current = false; };
      }, []);
      const refreshCatalog = useCallback(async () => {
        if (catalogBusy) return;
        setCatalogBusy(true);
        setCatalogError('');
        try {
          const startRes = await fetch(API + '/models/catalog/refresh', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ verify: true }),
          });
          let startJson = null;
          try { startJson = await startRes.json(); } catch (e) { startJson = null; }
          if (!startRes.ok || !startJson || startJson.ok === false) throw new Error((startJson && startJson.error) || ('HTTP ' + startRes.status));
          let job = startJson.job || null;
          if (catalogMounted.current) setCatalogJob(job);
          let polls = 0;
          while (job && job.running && polls < 480) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            polls += 1;
            if (!catalogMounted.current) return;
            const res = await fetch(API + '/models/catalog/status', { credentials: 'same-origin' });
            let json = null;
            try { json = await res.json(); } catch (e) { json = null; }
            if (!res.ok || !json || json.ok === false) throw new Error((json && json.error) || ('HTTP ' + res.status));
            job = json.catalog && json.catalog.job;
            if (catalogMounted.current) setCatalogJob(job || null);
          }
          if (job && job.error && catalogMounted.current) setCatalogError(job.error);
          if (typeof reload === 'function' && catalogMounted.current) await reload();
        } catch (e) {
          if (catalogMounted.current) setCatalogError(String((e && e.message) || e));
        } finally {
          if (catalogMounted.current) setCatalogBusy(false);
        }
      }, [catalogBusy, reload]);
      useEffect(() => {
        if (catalogAuto.current) return;
        const running = Boolean(catalogInfo.job && catalogInfo.job.running);
        if (!running && catalogInfo.generatedAt) return;
        catalogAuto.current = true;
        refreshCatalog();
      }, [catalogInfo, refreshCatalog]);
      useEffect(() => {
        if (!pendingDelete) return undefined;
        const timer = setTimeout(() => setPendingDelete(''), 4000);
        return () => clearTimeout(timer);
      }, [pendingDelete]);

      const openNew = () => {
        setFormError('');
        setForm({
          _isNew: true, id: '', name: '', kind: 'openai', provider: 'deepseek-official', model: '',
          upstreamModel: '', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyRef: 'DASHSCOPE_API_KEY', apiKeyValue: '',
          enabled: true, quality: '85', latencyMs: '1800', contextWindow: '131072', maxOutput: '16384', costIn: '1', costOut: '4',
          capabilities: 'reasoning, writing', efforts: '', defaultEffort: '', notes: '', passthroughReasoning: false,
        });
      };
      const openEdit = m => {
        setFormError('');
        setForm({
          _isNew: false, id: m.id, name: m.name || '', kind: m.kind || 'builtin', provider: m.provider || '', model: m.model || '',
          upstreamModel: m.upstreamModel || '', baseUrl: m.baseUrl || '', apiKeyRef: m.apiKeyRef || '', apiKeyValue: '',
          enabled: m.enabled !== false, quality: String(m.quality == null ? 80 : m.quality), latencyMs: String(m.latencyMs == null ? 1500 : m.latencyMs),
          contextWindow: String(m.contextWindow == null ? 131072 : m.contextWindow), maxOutput: String(m.maxOutput == null ? 16384 : m.maxOutput),
          costIn: String(m.costIn == null ? 1 : m.costIn), costOut: String(m.costOut == null ? 4 : m.costOut),
          capabilities: (m.capabilities || []).join(', '), efforts: (m.efforts || []).join(', '), defaultEffort: m.defaultEffort || '',
          notes: m.notes || '', passthroughReasoning: Boolean(m.passthroughReasoning),
        });
      };
      const set = (key, value) => setForm(prev => Object.assign({}, prev, { [key]: value }));
      const save = async () => {
        if (!form) return;
        const id = form.id.trim();
        if (!id) { setFormError('模型 id 不能为空'); return; }
        const payload = {
          id, name: form.name.trim() || id, kind: form.kind, enabled: Boolean(form.enabled),
          quality: toNum(form.quality, 80), latencyMs: toNum(form.latencyMs, 1500),
          contextWindow: toNum(form.contextWindow, 131072), maxOutput: toNum(form.maxOutput, 16384),
          costIn: toNum(form.costIn, 1), costOut: toNum(form.costOut, 4),
          capabilities: splitList(form.capabilities), efforts: splitList(form.efforts),
          defaultEffort: form.defaultEffort.trim(), notes: form.notes || '',
        };
        if (form.kind === 'builtin') {
          payload.provider = form.provider.trim();
          payload.model = form.model.trim() || id;
          if (!payload.provider) { setFormError('内置模型需要填写 provider，例如 deepseek-official'); return; }
          if (payload.provider === 'dsh-multi-router') { setFormError('内置模型的 provider 不能是 dsh-multi-router（插件自身路由名）。要接官方 API，请把类型改为「OpenAI 兼容官方接口」并填 baseUrl 与密钥引用。'); return; }
        } else {
          payload.upstreamModel = form.upstreamModel.trim() || id;
          payload.baseUrl = form.baseUrl.trim();
          payload.apiKeyRef = form.apiKeyRef.trim();
          if (!payload.baseUrl) { setFormError('OpenAI 兼容模型需要填写 baseUrl'); return; }
          if (!payload.apiKeyRef) { setFormError('需要填写密钥引用名 apiKeyRef'); return; }
          if (form.passthroughReasoning) payload.passthroughReasoning = true;
          if (form.apiKeyValue && form.apiKeyValue.trim()) payload.apiKeyValue = form.apiKeyValue.trim();
        }
        setFormError('');
        const res = await post('/models', { model: payload }, form._isNew ? '模型已添加' : '模型已更新');
        if (res) setForm(null);
      };
      const toggle = async (model, enabled) => {
        const next = allModels.map(m => m.id === model.id ? Object.assign({}, m, { enabled }) : m);
        await post('/config', { patch: { models: next } }, '已' + (enabled ? '启用' : '停用') + ' ' + (model.name || model.id));
      };
      const test = (id) => post('/models/test', { id, prompt: testPrompt.trim() || undefined }, '测试完成');
      const remove = async (id) => {
        if (pendingDelete !== id) { setPendingDelete(id); return; }
        const res = await post('/models/delete', { id }, '模型已删除');
        if (res) setPendingDelete('');
      };

      const activeJob = catalogJob || catalogInfo.job || null;
      const jobRunning = Boolean(activeJob && activeJob.running);
      const progress = activeJob && activeJob.total ? (' ' + activeJob.done + '/' + activeJob.total) : '';
      return h('div', { className: 'dmr-stack' },
        h(Fold, { title: '高级：API 可调用模型探测', open: false },
          h(Card, {
            title: 'API 可调用模型（先探测，再整理名单）',
          right: h('div', { className: 'dmr-actions' },
            h('span', { className: 'dmr-dim' }, catalogInfo.generatedAt ? ('最近探测 ' + formatTime(new Date(catalogInfo.generatedAt).getTime())) : '尚未探测'),
            h(Btn, { onClick: refreshCatalog, disabled: Boolean(busy) || catalogBusy || jobRunning }, (catalogBusy || jobRunning) ? ('探测中' + progress + '…') : '刷新 API 可用模型')),
        },
          h('div', { className: 'dmr-hint' }, '先读取每个已配置 API 的模型列表，再对候选聊天模型逐个发送最小请求验证可调用性。同一模型可由多个 API 调用时，模型选择中会显示为「模型名（API）」，例如 DeepSeek V4 Pro（官方）与 DeepSeek V4 Pro（阿里云）。自动发现的模型只用于策略、Agent 覆盖、规则等显式选择，不参与自动评分，也不会自动加入任务链。'),
          catalogError ? h('div', { className: 'dmr-banner dmr-banner-error' }, '模型探测失败：' + catalogError) : null,
          jobRunning ? h('div', { className: 'dmr-banner' }, '正在探测' + (activeJob.phase === 'listing' ? '各 API 模型列表' : '可调用性') + progress + (activeJob.current ? (' · ' + activeJob.current) : '') + '…') : null,
          apiList.length === 0 && !jobRunning
            ? h('div', { className: 'dmr-dim' }, '尚无探测结果。点击「刷新 API 可用模型」开始；首次探测通常需要 2–3 分钟。')
            : null,
          apiList.length > 0 ? h('div', { className: 'dmr-form-box' },
            h('div', { className: 'dmr-card-head' },
              h('span', { className: 'dmr-strong' }, '已整理的可调用模型名单'),
              h('span', { className: 'dmr-dim' }, '共 ' + catalogGroups.reduce((n, group) => n + group.length, 0) + ' 个；同一个模型可由多个 API 调用时，依次列出并标注 API')),
            catalogGroups.length > 0
              ? h('div', { className: 'dmr-actions', style: { maxHeight: '220px', overflow: 'auto' } },
                catalogGroups.map(group => group.map(x => h('span', {
                  key: x.api.id + '::' + x.model,
                  className: 'dmr-tag',
                  title: (x.api.label || x.api.id) + ' · ' + x.model,
                }, x.display))))
              : h('div', { className: 'dmr-dim' }, '尚无验证通过的可调用聊天模型')) : null,
          apiList.map(api => h('div', { key: api.id, className: 'dmr-form-box' },
            h('div', { className: 'dmr-card-head' },
              h('div', { className: 'dmr-toolbar' },
                h('span', { className: 'dmr-strong' }, api.label || api.id),
                h('span', { className: 'dmr-mono dmr-dim' }, api.baseUrl || api.provider || '')),
              h('span', { className: 'dmr-dim' }, '列出 ' + (api.listedCount == null ? '-' : api.listedCount) + ' · 可调用 ' + (api.callableCount == null ? '-' : api.callableCount) + ' · 不可调用 ' + (api.failedCount == null ? '-' : api.failedCount) + (api.skippedNonChat ? (' · 非聊天模型 ' + api.skippedNonChat) : ''))),
            api.error ? h('div', { className: 'dmr-hint' }, '提示：' + api.error) : null)))),
        h(Card, { title: '模型注册表', right: h('span', { className: 'dmr-dim' }, '内置模型沿用 DSH provider；OpenAI 兼容模型由插件适配器直连；自动发现条目在「API 可调用模型」中管理') },
          h('div', { className: 'dmr-table-wrap' },
            h('table', { className: 'dmr-table' },
              h('thead', null, h('tr', null, ['启用', '模型', '实际路由', '健康', '操作'].map(t => h('th', { key: t }, t)))),
              h('tbody', null, models.map(m => {
                const hh = health[m.id];
                const sec = secrets[m.apiKeyRef];
                const fixed = m.kind === 'builtin' && m.provider === 'dsh-multi-router';
                return h('tr', { key: m.id },
                  h('td', null, h('input', { type: 'checkbox', checked: m.enabled !== false, disabled: Boolean(busy), onChange: e => toggle(m, e.target.checked) })),
                  h('td', null,
                    h('div', { className: 'dmr-strong' }, modelLabel(m, labels)),
                    h('div', { className: 'dmr-mono dmr-dim' }, m.id),
                    h('div', { className: 'dmr-dim' }, '质量 ' + m.quality + ' · 成本 ¥' + m.costIn + '/' + m.costOut + ' · 评分基线延迟 ' + m.latencyMs + 'ms'),
                    (m.capabilities || []).map(c => h('span', { key: c, className: 'dmr-tag' }, c)),
                    m.notes ? h('div', { className: 'dmr-hint' }, m.notes) : null),
                  h('td', null,
                    h('div', { className: 'dmr-mono' }, m.kind === 'openai' ? ('openai: ' + (m.upstreamModel || m.id)) : (m.provider + '/' + m.model)),
                    m.kind === 'openai' ? h('div', { className: 'dmr-mono dmr-dim' }, m.baseUrl || '') : null,
                    m.kind === 'openai' ? h('div', { className: 'dmr-dim' }, '密钥 ' + (m.apiKeyRef || '未设置') + '：' + (sec && sec.configured ? '已配置' : '未配置')) : null,
                    fixed ? h('div', { className: 'dmr-bad' }, '配置有误：内置模型不能使用 dsh-multi-router 作为 provider，请改成 OpenAI 兼容官方接口') : null),
                  h('td', null, hh
                    ? h('span', { className: hh.ok ? 'dmr-ok' : 'dmr-bad', title: hh.error || hh.sample || '' }, hh.ok ? ('✓ 实测 ' + hh.latencyMs + 'ms') : '✗ 失败')
                    : h('span', { className: 'dmr-dim' }, '未测试')),
                  h('td', null, h('div', { className: 'dmr-actions' },
                    h(Btn, { onClick: () => test(m.id), disabled: Boolean(busy), title: '发送一条最小请求验证可调用性' }, '测试'),
                    h(Btn, { onClick: () => openEdit(m), disabled: Boolean(busy) }, '编辑'),
                    h(Btn, { onClick: () => remove(m.id), disabled: Boolean(busy), kind: 'danger' }, pendingDelete === m.id ? '确认删除' : '删除'))));
              }))))),
          h('div', { className: 'dmr-toolbar' },
            h(Btn, { kind: 'primary', onClick: openNew, disabled: Boolean(busy) }, '＋ 添加模型'),
            h('input', { className: 'dmr-input dmr-grow', placeholder: '自定义测试提示词（可选，默认：只回复 OK）', value: testPrompt, onChange: e => setTestPrompt(e.target.value) })),
        form ? h('div', { className: 'dmr-form-box' },
          h('div', { className: 'dmr-card-head' },
            h('h4', { className: 'dmr-card-title' }, form._isNew ? '添加模型' : ('编辑模型 · ' + form.id)),
            h('div', { className: 'dmr-actions' }, h(Btn, { onClick: () => setForm(null), disabled: Boolean(busy) }, '取消'))),
          formError ? h('div', { className: 'dmr-banner dmr-banner-error' }, formError) : null,
          h('div', { className: 'dmr-grid-2' },
            h(Field, { label: '模型 id' }, h(TextInput, { value: form.id, disabled: !form._isNew, onChange: v => set('id', v), placeholder: '例如 qwen-4.0-max' })),
            h(Field, { label: '显示名称' }, h(TextInput, { value: form.name, onChange: v => set('name', v) })),
            h(Field, { label: '类型', hint: KIND_HINTS[form.kind] }, h(Select, { value: form.kind, onChange: v => set('kind', v), options: KIND_OPTIONS })),
            form.kind === 'builtin' ? h(Field, { label: 'Provider（DSH 路由名）' }, h(TextInput, { value: form.provider, onChange: v => set('provider', v), placeholder: 'deepseek-official' })) : null,
            form.kind === 'builtin' ? h(Field, { label: '上游模型 id' }, h(TextInput, { value: form.model, onChange: v => set('model', v), placeholder: 'deepseek-flash' })) : null,
            form.kind === 'openai' ? h(Field, { label: '上游模型 id' }, h(TextInput, { value: form.upstreamModel, onChange: v => set('upstreamModel', v), placeholder: 'qwen4-max' })) : null,
            form.kind === 'openai' ? h(Field, { label: 'Base URL' }, h(TextInput, { value: form.baseUrl, onChange: v => set('baseUrl', v), placeholder: 'https://…/compatible-mode/v1' })) : null,
            form.kind === 'openai' ? h(Field, { label: '密钥引用名（apiKeyRef）' }, h(TextInput, { value: form.apiKeyRef, onChange: v => set('apiKeyRef', v), placeholder: 'DASHSCOPE_API_KEY' })) : null,
            form.kind === 'openai' ? h(Field, { label: '密钥值（可选；留空则保持原值）' }, h(TextInput, { type: 'password', value: form.apiKeyValue, onChange: v => set('apiKeyValue', v), placeholder: secrets[form.apiKeyRef] && secrets[form.apiKeyRef].configured ? '已配置，留空不变' : '写入 credentials' })) : null),
          h(Fold, { title: '高级：评分、成本与能力标签', open: false },
            h('div', { className: 'dmr-grid' },
              h(Field, { label: '质量分 0-100' }, h(NumInput, { value: form.quality, onChange: v => set('quality', String(v)), min: 0, max: 100 })),
              h(Field, { label: '评分基线延迟 ms（仅参与打分，不是实测值）' }, h(NumInput, { value: form.latencyMs, onChange: v => set('latencyMs', String(v)), min: 0 })),
              h(Field, { label: '上下文窗口' }, h(NumInput, { value: form.contextWindow, onChange: v => set('contextWindow', String(v)), min: 1 })),
              h(Field, { label: '最大输出 tokens' }, h(NumInput, { value: form.maxOutput, onChange: v => set('maxOutput', String(v)), min: 1 })),
              h(Field, { label: '成本 输入 ¥/1M' }, h(NumInput, { value: form.costIn, onChange: v => set('costIn', String(v)), min: 0, step: 0.1 })),
              h(Field, { label: '成本 输出 ¥/1M' }, h(NumInput, { value: form.costOut, onChange: v => set('costOut', String(v)), min: 0, step: 0.1 }))),
            h('div', { className: 'dmr-grid-2' },
              h(Field, { label: '能力标签（逗号分隔）', hint: 'coding/ppt/data/summary/writing/reasoning/vision/speed/tools/long-context 等，专项加分按标签计算' }, h(TextInput, { value: form.capabilities, onChange: v => set('capabilities', v) })),
              h(Field, { label: '思考档位 efforts（逗号分隔，可空）' }, h(TextInput, { value: form.efforts, onChange: v => set('efforts', v), placeholder: 'low, high, max' })),
              h(Field, { label: '默认思考档位' }, h(TextInput, { value: form.defaultEffort, onChange: v => set('defaultEffort', v) })),
              h(Field, { label: '备注' }, h(TextInput, { value: form.notes, onChange: v => set('notes', v) })))),
          h('div', { className: 'dmr-toolbar' },
            h(Chk, { checked: form.enabled, onChange: v => set('enabled', v) }, '启用该模型'),
            form.kind === 'openai' ? h(Chk, { checked: form.passthroughReasoning, onChange: v => set('passthroughReasoning', v) }, '回传 reasoning_content（DeepSeek thinking 多轮工具调用需要）') : null),
          h('div', { className: 'dmr-toolbar' }, h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存模型')))
          : null);
    }

    /* ------------------------------------------------ Weights tab */
    function WeightsTab({ data, post, busy }) {
      const [taskType, setTaskType] = useState('ppt');
      const [draft, setDraft] = useSyncedDraft(JSON.stringify(data.config.weights), () => Object.assign({}, data.config.weights));
      const names = useMemo(() => mapById(data.config.models), [data.config.models]);
      const labels = useMemo(() => modelLabelMap(data.config.models), [data.config.models]);
      const sum = WEIGHT_KEYS.reduce((n, k) => n + Number(draft[k] || 0), 0);
      const scores = (data.scores && data.scores[taskType]) || [];
      const apply = () => post('/config', { patch: { weights: draft } }, '权重已保存并立即生效');
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: '权重滑块', right: h('span', { className: 'dmr-dim' }, '合计 ' + sum.toFixed(2) + '（保存时自动归一化）') },
          WEIGHT_KEYS.map(key => h('div', { key, className: 'dmr-slider-row' },
            h('span', { className: 'dmr-slider-label' }, WEIGHT_LABELS[key]),
            h('input', { type: 'range', min: 0, max: 1, step: 0.01, className: 'dmr-range', value: Number(draft[key] || 0), onChange: e => setDraft(Object.assign({}, draft, { [key]: Number(e.target.value) })) }),
            h('span', { className: 'dmr-slider-value' }, Math.round(Number(draft[key] || 0) * 100) + '%'))),
          h('div', { className: 'dmr-toolbar' },
            h(Btn, { kind: 'primary', onClick: apply, disabled: Boolean(busy) }, '应用权重（立即生效）'),
            h(Btn, { onClick: () => setDraft(Object.assign({}, data.config.weights)), disabled: Boolean(busy) }, '还原')),
          h('div', { className: 'dmr-hint' }, '总分 = 质量×权重 + 速度×权重 + 成本×权重 + 上下文×权重 + 专项×权重，再加任务链顺位加分（首位 +0.12，依次递减）。规则命中与 Agent 覆盖优先于评分。')),
        h(Card, { title: '策略预设' },
          h('div', { className: 'dmr-toolbar' }, Object.keys(data.presets || {}).map(name => h('div', { key: name, className: 'dmr-preset' },
            h(Btn, { onClick: () => post('/preset', { name }, '已应用预设「' + data.presets[name].name + '」'), disabled: Boolean(busy) }, data.presets[name].name),
            h('div', { className: 'dmr-hint' }, data.presets[name].description))))),
        h(Card, {
          title: '评分明细（当前生效配置）',
          right: h(Select, { value: taskType, onChange: setTaskType, options: TASK_TYPES.map(t => [t, TASK_LABELS[t] || t]) }),
        },
          h('div', { className: 'dmr-table-wrap' },
            h('table', { className: 'dmr-table' },
              h('thead', null, h('tr', null, ['模型', '链内顺位', '总分', '加权分', '顺位加分', '质量', '速度', '成本', '上下文', '专项'].map(t => h('th', { key: t }, t)))),
              h('tbody', null, scores.map(r => h('tr', { key: r.modelId },
                h('td', null, modelLabel(names[r.modelId], labels) || r.modelId),
                h('td', null, r.chainIndex >= 0 ? (r.chainIndex + 1) : '—'),
                h('td', { className: 'dmr-strong' }, r.total),
                h('td', null, r.weighted),
                h('td', null, r.bonus),
                ['quality', 'speed', 'cost', 'context', 'specialty'].map(p => h('td', { key: p }, r.parts ? r.parts[p] : null)))))))));
    }

    /* ------------------------------------------------ Chains tab */
    function ChainsTab({ data, post, busy }) {
      const [taskType, setTaskType] = useState('coding');
      const [dragIndex, setDragIndex] = useState(-1);
      const [addId, setAddId] = useState('');
      const chainKey = taskType + '|' + JSON.stringify(data.config.taskChains[taskType] || []);
      const [chain, setChain] = useSyncedDraft(chainKey, () => (data.config.taskChains[taskType] || []).slice());
      useEffect(() => { setDragIndex(-1); }, [taskType]);
      const names = useMemo(() => mapById(data.config.models), [data.config.models]);
      const labels = useMemo(() => modelLabelMap(data.config.models), [data.config.models]);
      const selectable = useMemo(() => selectableModels(data.config.models), [data.config.models]);
      const modelIds = selectable.map(m => m.id);
      const move = (from, to) => {
        if (from < 0 || from >= chain.length || from === to || to < 0 || to >= chain.length) return;
        const next = chain.slice();
        const item = next.splice(from, 1)[0];
        next.splice(to, 0, item);
        setChain(next);
      };
      const add = () => {
        const id = addId || modelIds.find(x => !chain.includes(x)) || '';
        if (!id || chain.includes(id)) return;
        setChain(chain.concat([id]));
        setAddId('');
      };
      const save = () => post('/config', { patch: { taskChains: Object.assign({}, data.config.taskChains, { [taskType]: chain }) } }, '任务链已保存，立即生效');
      return h('div', { className: 'dmr-stack' },
        h(Card, {
          title: '任务链（拖拽排序 / 上下移动）',
          right: h(Select, { value: taskType, onChange: setTaskType, options: TASK_TYPES.map(t => [t, TASK_LABELS[t] || t]) }),
        },
          h('div', { className: 'dmr-hint' }, '任务链同时决定评分顺位加分和故障转移顺序：排在前面的模型在评分时加分，主模型失败时按链顺序自动切换。停用的模型会被自动跳过。API 自动发现的模型只会在你把它明确加入任务链后参与该链；否则不会进入自动评分。'),
          h('div', { className: 'dmr-chain-list' }, chain.length === 0
            ? h('div', { className: 'dmr-dim' }, '该任务链为空（将回退到通用任务链）')
            : chain.map((id, index) => h('div', {
              key: id,
              className: 'dmr-chain-row' + (dragIndex === index ? ' dmr-dragging' : ''),
              draggable: true,
              onDragStart: () => setDragIndex(index),
              onDragOver: e => { e.preventDefault(); },
              onDrop: e => { e.preventDefault(); if (dragIndex >= 0) move(dragIndex, index); setDragIndex(-1); },
              onDragEnd: () => setDragIndex(-1),
            },
              h('span', { className: 'dmr-drag-handle', title: '拖拽排序' }, '⠿'),
              h('span', { className: 'dmr-chain-idx' }, index + 1),
              h('span', { className: 'dmr-strong' }, modelLabel(names[id], labels) || id),
              h('span', { className: 'dmr-mono dmr-dim' }, id),
              names[id] && names[id].enabled === false ? h('span', { className: 'dmr-bad' }, '已停用') : null,
              h('span', { className: 'dmr-actions' },
                h(Btn, { onClick: () => move(index, index - 1), disabled: index === 0, title: '上移' }, '↑'),
                h(Btn, { onClick: () => move(index, index + 1), disabled: index === chain.length - 1, title: '下移' }, '↓'),
                h(Btn, { onClick: () => setChain(chain.filter((_, i) => i !== index)), kind: 'danger' }, '移除'))))),
          h('div', { className: 'dmr-toolbar' },
            h(Select, { value: addId, onChange: setAddId, options: [['', '选择要追加的模型']].concat(modelIds.filter(id => !chain.includes(id)).map(id => [id, modelLabel(names[id], labels) || id])) }),
            h(Btn, { onClick: add, disabled: Boolean(busy) || chain.length >= modelIds.length }, '追加到末尾'),
            h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存任务链（立即生效）')),
          h('div', { className: 'dmr-hint' }, '当前顺序：' + (chain.length ? chain.join(' → ') : '（空）'))));
    }

    /* ------------------------------------------------ Policies tab */
    function PoliciesTab({ data, post, busy }) {
      const models = data.config.models || [];
      const labels = useMemo(() => modelLabelMap(models), [models]);
      const modelIds = selectableModels(models).map(m => m.id);
      const names = useMemo(() => mapById(models), [models]);
      const policyKey = JSON.stringify(data.config.subagentPolicies || []);
      const [policies, setPolicies] = useSyncedDraft(policyKey, () => cloneJson(data.config.subagentPolicies || []));
      const [drag, setDrag] = useState(null);
      const [addIds, setAddIds] = useState({});
      const update = (index, patch) => setPolicies(prev => prev.map((item, i) => i === index ? Object.assign({}, item, patch) : item));
      const updateOrder = (index, makeNext) => setPolicies(prev => prev.map((item, i) => i === index ? Object.assign({}, item, { order: makeNext((item.order || []).slice()) }) : item));
      const move = (policyIndex, from, to) => {
        if (from < 0 || to < 0 || from === to) return;
        updateOrder(policyIndex, order => {
          if (from >= order.length || to >= order.length) return order;
          const [item] = order.splice(from, 1);
          order.splice(to, 0, item);
          return order;
        });
      };
      const addPolicy = () => setPolicies(prev => prev.concat([{
        id: 'policy-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
        name: '策略 ' + (prev.length + 1), enabled: true, order: [],
      }]));
      const copyPolicy = index => setPolicies(prev => {
        const source = prev[index] || {};
        const copy = Object.assign({}, source, {
          id: 'policy-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          name: (source.name || '策略') + ' 副本',
          order: (source.order || []).slice(),
        });
        const next = prev.slice();
        next.splice(index + 1, 0, copy);
        return next;
      });
      const removePolicy = index => setPolicies(prev => prev.filter((_, i) => i !== index));
      const addToOrder = (index, policy) => {
        const order = (policy.order || []).slice();
        const chosen = addIds[policy.id] || modelIds.find(id => !order.includes(id)) || '';
        if (!chosen || order.includes(chosen)) return;
        order.push(chosen);
        update(index, { order });
        setAddIds(prev => Object.assign({}, prev, { [policy.id]: '' }));
      };
      const usedCount = id => (data.config.agentOverrides || []).filter(item => item.policyId === id).length;
      const save = () => post('/config', { patch: { subagentPolicies: policies } }, '子智能体调用策略已保存，立即生效');
      const cards = policies.map((policy, index) => {
        const order = policy.order || [];
        const available = modelIds.filter(id => !order.includes(id));
        const rows = order.map((id, orderIndex) => h('div', {
          key: id,
          className: 'dmr-chain-row' + (drag && drag.policyIndex === index && drag.index === orderIndex ? ' dmr-dragging' : ''),
          draggable: true,
          onDragStart: () => setDrag({ policyIndex: index, index: orderIndex }),
          onDragOver: e => { e.preventDefault(); },
          onDrop: e => { e.preventDefault(); if (drag && drag.policyIndex === index) move(index, drag.index, orderIndex); setDrag(null); },
          onDragEnd: () => setDrag(null),
        },
          h('span', { className: 'dmr-drag-handle', title: '拖拽排序' }, '⠿'),
          h('span', { className: 'dmr-chain-idx' }, orderIndex + 1),
          h('span', { className: 'dmr-strong' }, modelLabel(names[id], labels) || id),
          h('span', { className: 'dmr-mono dmr-dim' }, id),
          names[id] && names[id].enabled === false ? h('span', { className: 'dmr-bad' }, names[id].catalogOnly ? '不可用' : '已停用') : null,
          h('span', { className: 'dmr-actions' },
            h(Btn, { onClick: () => move(index, orderIndex, orderIndex - 1), disabled: orderIndex === 0, title: '上移' }, '↑'),
            h(Btn, { onClick: () => move(index, orderIndex, orderIndex + 1), disabled: orderIndex === order.length - 1, title: '下移' }, '↓'),
            h(Btn, { onClick: () => updateOrder(index, current => current.filter((_, i) => i !== orderIndex)), kind: 'danger' }, '移除'))));
        return h('div', { key: policy.id || index, className: 'dmr-form-box' },
          h('div', { className: 'dmr-card-head' },
            h('div', { className: 'dmr-toolbar' },
              h(Chk, { checked: policy.enabled !== false, onChange: v => update(index, { enabled: v }) }, '启用'),
              h('input', { className: 'dmr-input', style: { maxWidth: '280px' }, placeholder: '策略名称', value: policy.name || '', onChange: e => update(index, { name: e.target.value }) }),
              h('span', { className: 'dmr-dim' }, '被 ' + usedCount(policy.id) + ' 个 Agent 覆盖使用')),
            h('div', { className: 'dmr-actions' },
              h(Btn, { onClick: () => copyPolicy(index), disabled: Boolean(busy) }, '复制'),
              h(Btn, { kind: 'danger', onClick: () => removePolicy(index), disabled: Boolean(busy) }, '删除'))),
          h('div', { className: 'dmr-chain-list' }, order.length === 0
            ? h('div', { className: 'dmr-dim' }, '该策略为空；保存后使用它的覆盖会回退到 primary / chain。')
            : rows),
          h('div', { className: 'dmr-toolbar' },
            h(Select, {
              value: addIds[policy.id] || '',
              onChange: v => setAddIds(prev => Object.assign({}, prev, { [policy.id]: v })),
              options: [['', '选择要追加的接口']].concat(available.map(id => [id, modelLabel(names[id], labels) || id])),
            }),
            h(Btn, { onClick: () => addToOrder(index, policy), disabled: Boolean(busy) || order.length >= modelIds.length }, '追加到末尾')),
          h('div', { className: 'dmr-hint' }, '当前顺序：' + (order.length ? order.join(' → ') : '（空）')));
      });
      return h('div', { className: 'dmr-stack' },
        h(Card, {
          title: '子智能体调用策略（可保存多个）',
          right: h('div', { className: 'dmr-actions' },
            h(Btn, { onClick: addPolicy, disabled: Boolean(busy) }, '＋ 新建策略'),
            h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存全部策略')),
        },
          h('div', { className: 'dmr-hint' }, '每个策略是一份完整、严格的接口顺序：排第一为主模型，失败后按顺序切换。策略内未列出的接口不会被该策略调用；可把暂不使用的 Kimi 移出策略或放在末尾。模型来自「模型管理 → API 可调用模型」的探测结果；同一模型有多个 API 时以「模型名（API）」区分。策略启用后，在「Agent 覆盖」中为子智能体选择它即可；修改策略后自动生效。'),
          policies.length === 0 ? h('div', { className: 'dmr-dim' }, '暂无子智能体调用策略。点击「＋ 新建策略」创建第一份顺序。') : null,
          cards,
          h('div', { className: 'dmr-toolbar' }, h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存全部策略'))));
    }

    /* ------------------------------------------------ Overrides tab */
    function OverridesTab({ data, post, busy }) {
      const models = data.config.models || [];
      const labels = useMemo(() => modelLabelMap(models), [models]);
      const selectable = useMemo(() => selectableModels(models), [models]);
      const policies = data.config.subagentPolicies || [];
      const [list, setList] = useSyncedDraft(JSON.stringify(data.config.agentOverrides || []), () => cloneJson(data.config.agentOverrides || []));
      const update = (index, patch) => setList(prev => prev.map((item, i) => i === index ? Object.assign({}, item, patch) : item));
      const updateMatch = (index, patch) => setList(prev => prev.map((item, i) => i === index ? Object.assign({}, item, { match: Object.assign({}, item.match || {}, patch) }) : item));
      const toggleChain = (index, id, checked) => setList(prev => prev.map((item, i) => {
        if (i !== index) return item;
        const chain = item.chain || [];
        return Object.assign({}, item, { chain: checked ? chain.concat(chain.includes(id) ? [] : [id]) : chain.filter(x => x !== id) });
      }));
      const selectPolicy = (index, policyId) => setList(prev => prev.map((item, i) => {
        if (i !== index) return item;
        const previousPolicy = policies.find(p => p.id === item.policyId);
        if (!policyId) {
          const order = previousPolicy ? (previousPolicy.order || []).slice() : [];
          return Object.assign({}, item, { policyId: '', primary: order[0] || item.primary || '', chain: order.slice(1) });
        }
        const policy = policies.find(p => p.id === policyId);
        const order = policy ? (policy.order || []).slice() : [];
        return Object.assign({}, item, { policyId, primary: order[0] || item.primary || '', chain: order.slice(1) });
      }));
      const add = () => setList(prev => prev.concat([{ id: 'override-' + Date.now(), name: '', enabled: true, match: { agentId: '', preset: '', titleIncludes: '' }, policyId: '', primary: selectable[0] ? selectable[0].id : '', chain: [] }]));
      const save = () => post('/config', { patch: { agentOverrides: list } }, 'Agent 覆盖已保存，立即生效');
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: '按 Agent 覆盖', right: h('div', { className: 'dmr-actions' }, h(Btn, { onClick: add, disabled: Boolean(busy) }, '＋ 添加覆盖'), h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存覆盖')) },
          h('div', { className: 'dmr-hint' }, '匹配条件（agentId 支持 * 通配、preset、标题包含）全部满足才生效；至少填写一个条件。子智能体请优先填写真实 agentId，避免续步退回默认路由。primary 设为「不接管」时该 Agent 完全沿用 DSH 自己的模型选择。优先级：临时/换将覆盖 > Agent 覆盖/策略 > 规则 > 权重评分。'),
          list.length === 0 ? h('div', { className: 'dmr-dim' }, '暂无 Agent 覆盖规则，所有 Agent 走统一路由。') : null,
          list.map((item, index) => {
            const policy = policies.find(p => p.id === item.policyId);
            const policyOrder = policy ? (policy.order || []).slice() : [];
            const policyUsable = Boolean(policy && policy.enabled !== false && policyOrder.length > 0);
            const chainField = h(Field, { label: '备用链 chain（勾选）' },
              h('div', { className: 'dmr-actions' }, selectable.map(m => h(Chk, {
                key: m.id,
                checked: (item.chain || []).includes(m.id),
                onChange: v => toggleChain(index, m.id, v),
              }, modelLabel(m, labels)))));
            return h('div', { key: item.id || index, className: 'dmr-form-box' },
              h('div', { className: 'dmr-card-head' },
                h('div', { className: 'dmr-toolbar' },
                  h(Chk, { checked: item.enabled !== false, onChange: v => update(index, { enabled: v }) }, '启用'),
                  h('input', { className: 'dmr-input', style: { maxWidth: '220px' }, placeholder: '覆盖名称（可选）', value: item.name || '', onChange: e => update(index, { name: e.target.value }) }),
                  h(Btn, { kind: 'danger', onClick: () => setList(prev => prev.filter((_, i) => i !== index)), disabled: Boolean(busy) }, '移除'))),
              h('div', { className: 'dmr-grid' },
                h(Field, { label: '匹配 agentId（* 通配）' }, h(TextInput, { value: (item.match && item.match.agentId) || '', onChange: v => updateMatch(index, { agentId: v }), placeholder: 'session-… 或 *' })),
                h(Field, { label: '匹配 preset（可选）' }, h(TextInput, { value: (item.match && item.match.preset) || '', onChange: v => updateMatch(index, { preset: v }), placeholder: '例如 coding / cordis' })),
                h(Field, { label: '标题包含（可选）' }, h(TextInput, { value: (item.match && item.match.titleIncludes) || '', onChange: v => updateMatch(index, { titleIncludes: v }) }))),
              h(Field, { label: '调取策略（可选）' }, h(Select, {
                value: item.policyId || '',
                onChange: v => selectPolicy(index, v),
                options: [['', '手动指定 primary + chain']].concat(policies.map(p => [p.id, (p.name || p.id) + (p.enabled === false ? '（已停用）' : '')])),
              })),
              policyUsable
                ? h('div', { className: 'dmr-hint' }, '策略顺序：' + policyOrder.map(id => modelLabel(models.find(m => m.id === id), labels) || id).join(' → ') + '。策略内未列出的接口不会被该子智能体调用；修改策略后自动生效。')
                : (item.policyId ? h('div', { className: 'dmr-hint' }, '策略不存在、已停用或为空，回退到下面的 primary + chain。') : null),
              policyUsable ? null : h('div', { className: 'dmr-grid-2' },
                h(Field, { label: '主模型 primary' }, h(Select, { value: item.primary || '', onChange: v => update(index, { primary: v }), options: modelOptions(models, { passthrough: true }) })),
                chainField));
          }),
          h('div', { className: 'dmr-toolbar' }, h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存覆盖'))));
    }

    /* ------------------------------------------------ Rules tab */
    function ruleToDraft(rule) {
      const when = rule.when || {};
      return {
        id: rule.id || ('rule-' + Date.now() + '-' + Math.floor(Math.random() * 1000)),
        name: rule.name || '', enabled: rule.enabled !== false,
        taskTypes: Array.isArray(when.taskTypes) ? when.taskTypes.slice() : [],
        keywords: (when.keywords || []).join(', '), regex: (when.regex || []).join('\n'),
        targetModelId: rule.targetModelId || '',
      };
    }
    function RulesTab({ data, post, busy }) {
      const models = data.config.models || [];
      const selectable = useMemo(() => selectableModels(models), [models]);
      const [list, setList] = useSyncedDraft(JSON.stringify(data.config.rules || []), () => (data.config.rules || []).map(ruleToDraft));
      const update = (index, patch) => setList(prev => prev.map((item, i) => i === index ? Object.assign({}, item, patch) : item));
      const toggleType = (index, type, checked) => setList(prev => prev.map((item, i) => {
        if (i !== index) return item;
        const types = item.taskTypes || [];
        return Object.assign({}, item, { taskTypes: checked ? types.concat(types.includes(type) ? [] : [type]) : types.filter(t => t !== type) });
      }));
      const add = () => setList(prev => prev.concat([{ id: 'rule-' + Date.now(), name: '', enabled: true, taskTypes: ['ppt'], keywords: '', regex: '', targetModelId: selectable[0] ? selectable[0].id : '' }]));
      const save = () => {
        const rules = list.map(r => ({
          id: r.id, name: r.name.trim(), enabled: Boolean(r.enabled),
          when: {
            taskTypes: r.taskTypes || [],
            keywords: splitList(r.keywords),
            regex: String(r.regex || '').split(/\n+/).map(s => s.trim()).filter(Boolean),
          },
          targetModelId: r.targetModelId,
        })).filter(r => r.targetModelId);
        post('/config', { patch: { rules } }, '路由规则已保存，立即生效');
      };
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: '路由规则（按顺序取第一条命中的规则）', right: h('div', { className: 'dmr-actions' }, h(Btn, { onClick: add, disabled: Boolean(busy) }, '＋ 添加规则'), h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存规则')) },
          h('div', { className: 'dmr-hint' }, '条件组为 AND：若同时填写任务类型与关键词/正则，需任务类型命中且关键词或正则之一命中；只填其中一组时只看该组。关键词不区分大小写，正则每行一条（不区分大小写）。'),
          list.length === 0 ? h('div', { className: 'dmr-dim' }, '暂无规则，全部交由权重评分。') : null,
          list.map((item, index) => h('div', { key: item.id || index, className: 'dmr-form-box' },
            h('div', { className: 'dmr-card-head' },
              h('div', { className: 'dmr-toolbar' },
                h(Chk, { checked: item.enabled, onChange: v => update(index, { enabled: v }) }, '启用'),
                h('input', { className: 'dmr-input', style: { minWidth: '260px', maxWidth: '480px' }, placeholder: '规则名称', value: item.name || '', onChange: e => update(index, { name: e.target.value }) }),
                h(Btn, { kind: 'danger', onClick: () => setList(prev => prev.filter((_, i) => i !== index)), disabled: Boolean(busy) }, '移除'))),
            h(Field, { label: '任务类型（可多选）' }, h('div', { className: 'dmr-actions' }, TASK_TYPES.map(t => h(Chk, { key: t, checked: (item.taskTypes || []).includes(t), onChange: v => toggleType(index, t, v) }, TASK_LABELS[t] || t)))),
            h('div', { className: 'dmr-grid-2' },
              h(Field, { label: '目标模型' }, h(Select, { value: item.targetModelId, onChange: v => update(index, { targetModelId: v }), options: modelOptions(models, { empty: true }) })),
              h(Field, { label: '关键词（逗号分隔）' }, h(TextInput, { value: item.keywords, onChange: v => update(index, { keywords: v }), placeholder: 'ppt, 幻灯片, 演示文稿' })),
              h(Field, { label: '正则表达式（每行一条，可空）' }, h('textarea', { className: 'dmr-input', value: item.regex, onChange: e => update(index, { regex: e.target.value }), placeholder: '例如 ^做.{0,6}(PPT|幻灯片)' }))))),
          h('div', { className: 'dmr-toolbar' }, h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存规则'))));
    }

    /* ------------------------------------------------ Collaboration / reliability tab */
    function CollabTab({ data, post, busy }) {
      const cfg = data.config;
      const models = cfg.models || [];
      const labels = useMemo(() => modelLabelMap(models), [models]);
      const selectable = useMemo(() => selectableModels(models), [models]);
      const init = () => ({
        collaboration: cloneJson(cfg.collaboration),
        stall: cloneJson(cfg.stall),
        fallback: cloneJson(cfg.fallback),
        budget: cloneJson(cfg.budget),
        keywordsText: ((cfg.collaboration && cfg.collaboration.relay && cfg.collaboration.relay.reviewKeywords) || []).join(', '),
      });
      const collabKey = JSON.stringify({ collaboration: cfg.collaboration, stall: cfg.stall, fallback: cfg.fallback, budget: cfg.budget });
      const [draft, setDraft] = useSyncedDraft(collabKey, init);
      const edit = (group, patch) => setDraft(prev => Object.assign({}, prev, { [group]: Object.assign({}, prev[group], patch) }));
      const editSub = (group, sub, patch) => setDraft(prev => Object.assign({}, prev, { [group]: Object.assign({}, prev[group], { [sub]: Object.assign({}, prev[group][sub], patch) }) }));
      const toggleArr = (group, key, value) => setDraft(prev => {
        const arr = prev[group][key] || [];
        const next = arr.includes(value) ? arr.filter(x => x !== value) : arr.concat([value]);
        return Object.assign({}, prev, { [group]: Object.assign({}, prev[group], { [key]: next }) });
      });
      const save = () => {
        const collaboration = cloneJson(draft.collaboration);
        collaboration.relay = Object.assign({}, collaboration.relay, { reviewKeywords: splitList(draft.keywordsText) });
        post('/config', { patch: { collaboration, stall: draft.stall, fallback: draft.fallback, budget: draft.budget } }, '协同与容错配置已保存，立即生效');
      };
      const c = draft.collaboration;
      const st = draft.stall;
      const fb = draft.fallback;
      const bg = draft.budget;
      const codes = FALLBACK_CODES.concat((fb.codes || []).filter(code => !FALLBACK_CODES.includes(code)));
      const toggleCode = code => edit('fallback', { codes: (fb.codes || []).includes(code) ? (fb.codes || []).filter(x => x !== code) : (fb.codes || []).concat([code]) });
      const modelSel = (value, onChange) => h(Select, { value: value || '', onChange, options: modelOptions(models, { empty: true }) });
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: '停滞检测与协同换将', right: h(Chk, { checked: st.enabled, onChange: v => edit('stall', { enabled: v }) }, '启用停滞检测') },
          h('div', { className: 'dmr-hint' }, '当主模型长时间无进展、连续工具错误、步数过多或单回合 token 超限时，插件调用辅助模型给出建议并把交接摘要 + 建议注入上下文；action=both 时同时切换 strongModelId 继续同一任务，完整历史保留不丢上下文。'),
          h('div', { className: 'dmr-grid' },
            h(Field, { label: '无进展时间窗口（秒）' }, h(NumInput, { value: st.windowSeconds, onChange: v => edit('stall', { windowSeconds: v }), min: 10 })),
            h(Field, { label: '最大无进展步数' }, h(NumInput, { value: st.maxStepsWithoutProgress, onChange: v => edit('stall', { maxStepsWithoutProgress: v }), min: 1 })),
            h(Field, { label: '连续工具错误阈值' }, h(NumInput, { value: st.maxToolErrors, onChange: v => edit('stall', { maxToolErrors: v }), min: 1 })),
            h(Field, { label: '冷却步数' }, h(NumInput, { value: st.cooldownSteps, onChange: v => edit('stall', { cooldownSteps: v }), min: 0 })),
            h(Field, { label: '每回合最多干预（0=不限）' }, h(NumInput, { value: st.maxPerTurn, onChange: v => edit('stall', { maxPerTurn: v }), min: 0 })),
            h(Field, { label: '单回合 token 阈值（0=关闭）' }, h(NumInput, { value: st.maxTurnTokens, onChange: v => edit('stall', { maxTurnTokens: v }), min: 0 })),
            h(Field, { label: '干预动作' }, h(Select, { value: st.action, onChange: v => edit('stall', { action: v }), options: [['both', '咨询 + 换将（推荐）'], ['consult', '仅辅助咨询'], ['escalate', '仅换将']] })),
            h(Field, { label: '换将模型 strongModelId' }, modelSel(st.strongModelId, v => edit('stall', { strongModelId: v }))),
            h(Field, { label: '辅助咨询模型 consultantModelId' }, modelSel(st.consultantModelId, v => edit('stall', { consultantModelId: v }))),
            h(Field, { label: '咨询最大输出 tokens' }, h(NumInput, { value: c.consult.maxTokens, onChange: v => editSub('collaboration', 'consult', { maxTokens: v }), min: 64 })),
            h(Field, { label: '咨询超时（毫秒）' }, h(NumInput, { value: c.consult.timeoutMs, onChange: v => editSub('collaboration', 'consult', { timeoutMs: v }), min: 1000 })),
            h(Field, { label: '交接摘要最大字符' }, h(NumInput, { value: c.handoff.maxChars, onChange: v => editSub('collaboration', 'handoff', { maxChars: v }), min: 200 })))),
        h(Card, { title: '故障转移（限流 / 超时 / 服务端错误自动换将）', right: h(Chk, { checked: fb.enabled, onChange: v => edit('fallback', { enabled: v }) }, '启用故障转移') },
          h('div', { className: 'dmr-hint' }, '主模型请求失败且失败码在下列集合中时，按任务链顺序切换到下一个未尝试模型重试当前 step（历史消息不变），并把切换写入日志和决策记录。'),
          h('div', { className: 'dmr-actions' }, codes.map(code => h(Chk, { key: code, checked: (fb.codes || []).includes(code), onChange: () => toggleCode(code) }, code))),
          h('div', { className: 'dmr-grid' },
            h(Field, { label: '最大重试次数' }, h(NumInput, { value: fb.maxAttempts, onChange: v => edit('fallback', { maxAttempts: v }), min: 0 })),
            h(Field, { label: '初始退避（毫秒）' }, h(NumInput, { value: fb.baseDelayMs, onChange: v => edit('fallback', { baseDelayMs: v }), min: 0 })),
            h(Field, { label: '最大退避（毫秒）' }, h(NumInput, { value: fb.maxDelayMs, onChange: v => edit('fallback', { maxDelayMs: v }), min: 0 })))),
        h(Card, { title: '会话 / 回合预算' },
          h('div', { className: 'dmr-grid' },
            h(Field, { label: '会话 token 上限（0=不限）' }, h(NumInput, { value: bg.perSessionTokens, onChange: v => edit('budget', { perSessionTokens: v }), min: 0 })),
            h(Field, { label: '回合 token 上限（0=不限）' }, h(NumInput, { value: bg.perTurnTokens, onChange: v => edit('budget', { perTurnTokens: v }), min: 0 })),
            h(Field, { label: '超预算动作' }, h(Select, { value: bg.action, onChange: v => edit('budget', { action: v }), options: [['warn', '提醒'], ['downgrade', '降级到省钱模型']] })),
            h(Field, { label: '省钱模型 cheapModelId' }, modelSel(bg.cheapModelId, v => edit('budget', { cheapModelId: v }))))),
        h(Card, { title: '多模型协同：串行接力 & 并行对比', right: h('span', { className: 'dmr-dim' }, '会产生额外 token 消耗，默认关闭') },
          h('div', { className: 'dmr-card-head' }, h('span', { className: 'dmr-strong' }, '串行接力（规划 → 执行 → 评审）'), h(Chk, { checked: c.relay.enabled, onChange: v => editSub('collaboration', 'relay', { enabled: v }) }, '启用')),
          h('div', { className: 'dmr-grid' },
            h(Field, { label: '规划模型 planModelId' }, modelSel(c.relay.planModelId, v => editSub('collaboration', 'relay', { planModelId: v }))),
            h(Field, { label: '执行模型 executeModelId' }, modelSel(c.relay.executeModelId, v => editSub('collaboration', 'relay', { executeModelId: v }))),
            h(Field, { label: '评审模型 reviewModelId' }, modelSel(c.relay.reviewModelId, v => editSub('collaboration', 'relay', { reviewModelId: v })))),
          h(Field, { label: '触发评审的关键词（逗号分隔，保存时解析）' }, h(TextInput, { value: draft.keywordsText, onChange: v => setDraft(prev => Object.assign({}, prev, { keywordsText: v })) })),
          h('div', { className: 'dmr-card-head' }, h('span', { className: 'dmr-strong' }, '并行对比（best-of-n 草稿 + 裁判挑选）'), h(Chk, { checked: c.parallel.enabled, onChange: v => editSub('collaboration', 'parallel', { enabled: v }) }, '启用')),
          h('div', { className: 'dmr-hint' }, '仅对勾选的任务类型、且每个回合的第一次请求执行：并行让多个模型各出一份草稿，裁判模型挑选最佳草稿后注入上下文，由主模型继续。'),
          h(Field, { label: '触发任务类型' }, h('div', { className: 'dmr-actions' }, TASK_TYPES.map(t => h(Chk, { key: t, checked: (c.parallel.taskTypes || []).includes(t), onChange: () => toggleArr('collaboration', 'parallel', t) }, TASK_LABELS[t] || t)))),
          h(Field, { label: '参与草稿的模型' }, h('div', { className: 'dmr-actions' }, selectable.map(m => h(Chk, { key: m.id, checked: (c.parallel.modelIds || []).includes(m.id), onChange: v => {
            const ids = c.parallel.modelIds || [];
            editSub('collaboration', 'parallel', { modelIds: v ? ids.concat(ids.includes(m.id) ? [] : [m.id]) : ids.filter(x => x !== m.id) });
          } }, modelLabel(m, labels))))),
          h('div', { className: 'dmr-grid' },
            h(Field, { label: '裁判模型 judgeModelId' }, modelSel(c.parallel.judgeModelId, v => editSub('collaboration', 'parallel', { judgeModelId: v }))),
            h(Field, { label: '草稿最大 tokens' }, h(NumInput, { value: c.parallel.maxTokens, onChange: v => editSub('collaboration', 'parallel', { maxTokens: v }), min: 64 })))),
        h('div', { className: 'dmr-toolbar' }, h(Btn, { kind: 'primary', onClick: save, disabled: Boolean(busy) }, '保存全部协同 / 容错配置')));
    }

    /* ------------------------------------------------ Monitor tab */
    function MonitorTab({ data, post, busy }) {
      const t = (data.stats && data.stats.total) || {};
      const names = mapById(data.config.models);
      const labels = useMemo(() => modelLabelMap(data.config.models), [data.config.models]);
      const [confirmReset, setConfirmReset] = useState(false);
      useEffect(() => {
        if (!confirmReset) return undefined;
        const timer = setTimeout(() => setConfirmReset(false), 4000);
        return () => clearTimeout(timer);
      }, [confirmReset]);
      const statsCards = [
        ['请求数', t.requests || 0], ['成功', t.successes || 0], ['失败', t.failures || 0], ['切换', t.switches || 0],
        ['停滞干预', t.stalls || 0], ['辅助咨询', t.consultCalls || 0], ['并行调用', t.parallelCalls || 0],
        ['输入 tokens', t.inputTokens || 0], ['输出 tokens', t.outputTokens || 0], ['缓存命中 tokens', t.cacheReadTokens || 0],
        ['估算成本', fmtCost(t.cost)], ['平均延迟', t.avgLatencyMs != null ? (t.avgLatencyMs + 'ms') : '—'], ['成功率', pct(t.successRate)],
      ];
      const byModel = Object.entries(data.stats && data.stats.byModel || {});
      const byTask = Object.entries(data.stats && data.stats.byTask || {});
      const decisions = (data.decisions || []).slice().reverse();
      const resetStats = async () => {
        if (!confirmReset) { setConfirmReset(true); return; }
        await post('/stats/reset', {}, '统计数据已重置');
        setConfirmReset(false);
      };
      return h('div', { className: 'dmr-stack' },
        h(Card, { title: '总览', right: h('div', { className: 'dmr-actions' }, h(Btn, { kind: 'danger', onClick: resetStats, disabled: Boolean(busy) }, confirmReset ? '确认重置统计' : '重置统计')) },
          h('div', { className: 'dmr-stat-grid' }, statsCards.map(([label, value]) => h('div', { key: label, className: 'dmr-stat' },
            h('div', { className: 'dmr-stat-label' }, label), h('div', { className: 'dmr-stat-value' }, String(value)))))),
        h(Card, { title: '按模型统计' },
          byModel.length === 0 ? h('div', { className: 'dmr-dim' }, '暂无调用记录') : h('div', { className: 'dmr-table-wrap' },
            h('table', { className: 'dmr-table' },
              h('thead', null, h('tr', null, ['模型', '请求', '成功', '失败', '成功率', '输入 tokens', '输出 tokens', '成本', '平均延迟', '切换'].map(x => h('th', { key: x }, x)))),
              h('tbody', null, byModel.map(([id, b]) => h('tr', { key: id },
                h('td', null, h('div', { className: 'dmr-strong' }, modelLabel(names[id], labels) || id), h('div', { className: 'dmr-mono dmr-dim' }, id)),
                h('td', null, b.requests || 0), h('td', null, b.successes || 0), h('td', null, b.failures || 0), h('td', null, pct(b.successRate)),
                h('td', null, b.inputTokens || 0), h('td', null, b.outputTokens || 0), h('td', null, fmtCost(b.cost)),
                h('td', null, b.avgLatencyMs != null ? (b.avgLatencyMs + 'ms') : '—'), h('td', null, b.switches || 0))))))),
        byTask.length > 0 ? h(Card, { title: '按任务类型统计' },
          h('div', { className: 'dmr-table-wrap' },
            h('table', { className: 'dmr-table' },
              h('thead', null, h('tr', null, ['任务类型', '请求', '成功', '失败', '成本'].map(x => h('th', { key: x }, x)))),
              h('tbody', null, byTask.map(([type, b]) => h('tr', { key: type },
                h('td', null, (TASK_LABELS[type] || type)), h('td', null, b.requests || 0), h('td', null, b.successes || 0),
                h('td', null, b.failures || 0), h('td', null, fmtCost(b.cost)))))))) : null,
        h(Card, { title: '最近决策日志', right: h('span', { className: 'dmr-dim' }, '记录于 ' + ((data.meta && data.meta.decisionsFile) || 'decisions.jsonl')) },
          decisions.length === 0 ? h('div', { className: 'dmr-dim' }, '暂无决策记录') : h('div', { className: 'dmr-decision-list' }, decisions.map((d, index) => h('div', { key: (d.time || 0) + '-' + index, className: 'dmr-decision' },
            h('span', { className: 'dmr-mono dmr-dim' }, formatTime(d.time) + ' '),
            h('span', { className: 'dmr-tag' }, d.kind || '-'),
            h('span', null, ' ' + (TASK_LABELS[d.taskType] || d.taskType || '') + ' · agent ' + (d.agentId || '-') + ' → ' + (d.modelId || d.modelName || '-') + (d.cascade ? '（' + d.cascade + '）' : '')),
            h('div', { className: 'dmr-dim' }, (d.reason || '') + (d.failureCode ? (' · 失败码 ' + d.failureCode) : '') + (d.failureMessage ? (' · ' + d.failureMessage) : ''))))),
        h(Card, { title: '运行信息' },
          h('div', { className: 'dmr-grid-2' },
            h('div', null, h('div', { className: 'dmr-dim' }, '数据目录'), h('div', { className: 'dmr-mono' }, (data.meta && data.meta.dataDir) || '-')),
            h('div', null, h('div', { className: 'dmr-dim' }, '配置文件（支持热加载）'), h('div', { className: 'dmr-mono' }, (data.meta && data.meta.configFile) || '-')),
            h('div', null, h('div', { className: 'dmr-dim' }, '临时覆盖文件（CLI: dsh-multi-router use）'), h('div', { className: 'dmr-mono' }, data.meta && data.meta.tempOverride ? (data.meta.tempOverride.modelId + ' → ' + formatTime(data.meta.tempOverride.expiresAt)) : '无')),
            h('div', null, h('div', { className: 'dmr-dim' }, '在线 Agent'), h('div', null, (data.agents || []).length === 0 ? '无' : (data.agents || []).map(a => h('div', { key: a.id, className: 'dmr-mono' }, a.id + ' · ' + (a.preset || '-') + ' · ' + (a.status || '-') + ' · ' + (a.title || '')))))))));
    }

    /* ------------------------------------------------ Subagent orchestration tab */
    function OrchestrationTab({ data, post, busy }) {
      const config = data.config || {};
      const orch = config.orchestrator || {};
      const stateOrch = data.orchestrator || {};
      const allModels = config.models || [];
      const models = selectableModels(allModels);
      const labels = useMemo(() => modelLabelMap(allModels), [allModels]);
      const modelOpts = useMemo(() => modelOptions(models), [models]);
      const taskClasses = orch.task_classes || {};
      const classNames = Object.keys(taskClasses);
      const feedback = stateOrch.feedback || {};
      const audit = stateOrch.audit || null;
      const serverLedger = Array.isArray(orch.ledger) ? orch.ledger : [];

      const [routeDraft, setRouteDraft] = useSyncedDraft(JSON.stringify(taskClasses), () => cloneJson(taskClasses));
      const [flagsDraft, setFlagsDraft] = useSyncedDraft(JSON.stringify({
        enabled: orch.enabled !== false, strict_policy: orch.strict_policy === true,
        native_selection_priority: orch.native_selection_priority !== false,
        respect_native_allowlist: orch.respect_native_allowlist !== false,
        apply_to_subagents: orch.apply_to_subagents !== false,
        respect_fork_inheritance: orch.respect_fork_inheritance !== false,
        demote_penalty: orch.demote_penalty == null ? 0.15 : orch.demote_penalty,
        max_subtask_input_tokens: (orch.context_budget && orch.context_budget.max_subtask_input_tokens) || 6000,
      }), () => ({
        enabled: orch.enabled !== false, strict_policy: orch.strict_policy === true,
        native_selection_priority: orch.native_selection_priority !== false,
        respect_native_allowlist: orch.respect_native_allowlist !== false,
        apply_to_subagents: orch.apply_to_subagents !== false,
        respect_fork_inheritance: orch.respect_fork_inheritance !== false,
        demote_penalty: orch.demote_penalty == null ? 0.15 : orch.demote_penalty,
        max_subtask_input_tokens: (orch.context_budget && orch.context_budget.max_subtask_input_tokens) || 6000,
      }));
      const [scalingDraft, setScalingDraft] = useSyncedDraft(JSON.stringify(orch.scaling || {}), () => Object.assign({
        start: 2, growth: 2, max_cap: 16, hard_cap_ratio: 0.3, pass_rate: 0.8,
        fail_rate: 0.3, low_quota_ratio: 0.2, wall_clock_gain_threshold: 1.0,
      }, orch.scaling || {}));
      const [ledgerDraft, setLedgerDraft] = useSyncedDraft(JSON.stringify(serverLedger), () => cloneJson(serverLedger));
      const [matrixDraft, setMatrixDraft] = useSyncedDraft(JSON.stringify(orch.capability_matrix || {}), () => cloneJson(orch.capability_matrix || {}));
      const [templateDraft, setTemplateDraft] = useSyncedDraft((orch.dispatch_template || '') + '\u0000' + (orch.receipt_template || ''), () => ({
        dispatch: orch.dispatch_template || '', receipt: orch.receipt_template || '',
      }));
      const [newClass, setNewClass] = useState('');
      const [newLedgerModel, setNewLedgerModel] = useState(modelOpts[0] ? modelOpts[0][0] : '');
      const [newMatrixModel, setNewMatrixModel] = useState(modelOpts[0] ? modelOpts[0][0] : '');
      const [preview, setPreview] = useState(null);
      const [previewInput, setPreviewInput] = useState({
        current_agents: (orch.scaling && orch.scaling.start) || 2,
        pass_rate: 0.9, fail_streak: 0, wall_clock_gain: 1.5, remaining_ratio: '',
      });

      const saveOrch = (patch, message) => post('/config', { patch: { orchestrator: patch } }, message);
      const classLabel = name => (TASK_CLASS_HINTS[name] ? name + ' · ' + TASK_CLASS_HINTS[name] : name);
      const updateClass = (name, patch) => setRouteDraft(prev => Object.assign({}, prev, {
        [name]: Object.assign({}, prev[name] || {}, patch),
      }));
      const addClassModel = (name, id) => {
        if (!id) return;
        setRouteDraft(prev => {
          const cur = prev[name] || {};
          const prefer = (cur.prefer || []).includes(id) ? cur.prefer : (cur.prefer || []).concat([id]);
          return Object.assign({}, prev, { [name]: Object.assign({}, cur, { prefer }) });
        });
      };
      const moveClassModel = (name, index, delta) => {
        setRouteDraft(prev => {
          const cur = prev[name] || {};
          const prefer = (cur.prefer || []).slice();
          const target = index + delta;
          if (target < 0 || target >= prefer.length) return prev;
          const tmp = prefer[index]; prefer[index] = prefer[target]; prefer[target] = tmp;
          return Object.assign({}, prev, { [name]: Object.assign({}, cur, { prefer }) });
        });
      };
      const removeClassModel = (name, id) => setRouteDraft(prev => {
        const cur = prev[name] || {};
        return Object.assign({}, prev, { [name]: Object.assign({}, cur, { prefer: (cur.prefer || []).filter(item => item !== id) }) });
      });
      const addTaskClass = () => {
        const name = String(newClass || '').trim().toLowerCase();
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || routeDraft[name]) return;
        setRouteDraft(prev => Object.assign({}, prev, {
          [name]: { weights: { quality: 0.4, latency: 0.3, cost: 0.3 }, prefer: models.slice(0, 3).map(m => m.id), force_stream: false },
        }));
        setNewClass('');
      };
      const removeTaskClass = name => {
        if (BUILTIN_TASK_CLASSES.includes(name)) return;
        setRouteDraft(prev => {
          const next = Object.assign({}, prev);
          delete next[name];
          return next;
        });
      };
      const saveTaskClasses = () => {
        const patch = {};
        for (const [name, cls] of Object.entries(routeDraft)) {
          patch[name] = { weights: cls.weights || {}, prefer: cls.prefer || [], force_stream: Boolean(cls.force_stream) };
        }
        for (const name of Object.keys(taskClasses)) {
          if (!routeDraft[name] && !BUILTIN_TASK_CLASSES.includes(name)) patch[name] = null;
        }
        saveOrch({ task_classes: patch }, '任务类路由已保存');
      };
      const involvedIds = useMemo(() => {
        const set = new Set();
        for (const cls of Object.values(routeDraft)) for (const id of (cls && cls.prefer) || []) set.add(id);
        for (const key of Object.keys(matrixDraft || {})) set.add(key);
        return Array.from(set);
      }, [JSON.stringify(routeDraft), JSON.stringify(matrixDraft)]);
      const ledgerRatio = (() => {
        const ratios = [];
        for (const row of ledgerDraft) {
          const remaining = Number(row.remaining); const initial = Number(row.initial);
          if (Number.isFinite(remaining) && Number.isFinite(initial) && initial > 0) ratios.push(Math.max(0, Math.min(1, remaining / initial)));
        }
        return ratios.length ? Math.min.apply(null, ratios) : null;
      })();
      const addLedgerRow = () => {
        if (!newLedgerModel || ledgerDraft.some(row => row.id === newLedgerModel)) return;
        const m = allModels.find(item => item.id === newLedgerModel);
        setLedgerDraft(prev => prev.concat([{
          id: newLedgerModel, label: modelLabel(m, labels), apiLabel: (m && m.apiLabel) || '',
          kind: 'cny', remaining: 0, initial: 0, expires: '', note: '',
        }]));
      };
      const addMatrixRow = () => {
        if (!newMatrixModel || matrixDraft[newMatrixModel]) return;
        const m = allModels.find(item => item.id === newMatrixModel);
        setMatrixDraft(prev => Object.assign({}, prev, {
          [newMatrixModel]: {
            quality: m ? toNum(m.quality, 70) / 100 : 0.7,
            latency_ms: m ? toNum(m.latencyMs, 1500) : 1500,
            cost: 0, success_rate: 0, samples: 0,
          },
        }));
      };
      const fillMatrixFromFeedback = () => {
        const next = cloneJson(matrixDraft || {});
        for (const id of involvedIds) {
          const m = allModels.find(item => item.id === id);
          const fb = feedback.interfaces && feedback.interfaces[id];
          const entry = Object.assign({}, next[id] || {});
          if (m) {
            if (entry.quality == null) entry.quality = toNum(m.quality, 70) / 100;
            if (entry.latency_ms == null) entry.latency_ms = toNum(m.latencyMs, 1500);
            if (entry.cost == null) entry.cost = 0;
          }
          if (fb) {
            if (fb.ema && fb.ema.quality != null) entry.quality = fb.ema.quality;
            if (fb.last && fb.last.total_ms != null) entry.latency_ms = fb.last.total_ms;
            if (fb.last && fb.last.cost != null) entry.cost = fb.last.cost;
            if (fb.samples > 0) entry.success_rate = Math.round((fb.successes / fb.samples) * 10000) / 10000;
            if (fb.samples > 0) entry.samples = fb.samples;
          }
          next[id] = entry;
        }
        setMatrixDraft(next);
      };

      const cards = [];
      cards.push(h(Card, {
        title: '任务类路由（按任务类打分，只在 prefer 内选主模型）',
        right: h('div', { className: 'dmr-actions' },
          h(Btn, { kind: 'primary', onClick: saveTaskClasses, disabled: Boolean(busy) }, '保存任务类'),
          h(Btn, { onClick: () => post('/orchestrator/audit', {}, '审核已刷新'), disabled: Boolean(busy) }, '重新审核')),
      },
        h('div', { className: 'dmr-hint' }, '子智能体未绑定 Agent 覆盖时，按任务类在 prefer 链内做 quality / latency / cost 加权打分；同分按 prefer 顺序。模型来自 API 可调用名单，重复模型显示为「模型名（API）」。'),
        h('div', { className: 'dmr-hint' }, '严格策略开启后，prefer 为空或全部不可用会返回 no_allowed_interface，不再回退到整个模型清单。'),
        Object.keys(routeDraft).map(name => {
          const cls = routeDraft[name] || {};
          const weights = cls.weights || {};
          const prefer = cls.prefer || [];
          const sum = toNum(weights.quality, 0) + toNum(weights.latency, 0) + toNum(weights.cost, 0);
          return h('div', { key: name, style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '10px', padding: '10px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            h('div', { className: 'dmr-card-head' },
              h('div', null,
                h('span', { className: 'dmr-strong' }, classLabel(name)),
                h('span', { className: 'dmr-dim', style: { marginLeft: '8px' } }, '权重合计 ' + sum.toFixed(2) + '（保存时归一化）')),
              BUILTIN_TASK_CLASSES.includes(name) ? h('span', { className: 'dmr-tag' }, '内置') :
                h(Btn, { kind: 'danger', onClick: () => removeTaskClass(name), disabled: Boolean(busy) }, '删除任务类')),
            h('div', { className: 'dmr-grid' },
              h(Field, { label: 'quality 质量权重' }, h(NumInput, { value: weights.quality, min: 0, max: 1, step: 0.05, onChange: v => updateClass(name, { weights: Object.assign({}, weights, { quality: v }) }) })),
              h(Field, { label: 'latency 延迟权重' }, h(NumInput, { value: weights.latency, min: 0, max: 1, step: 0.05, onChange: v => updateClass(name, { weights: Object.assign({}, weights, { latency: v }) }) })),
              h(Field, { label: 'cost 成本权重' }, h(NumInput, { value: weights.cost, min: 0, max: 1, step: 0.05, onChange: v => updateClass(name, { weights: Object.assign({}, weights, { cost: v }) }) })),
            ),
            h(Chk, { checked: Boolean(cls.force_stream), onChange: v => updateClass(name, { force_stream: v }) }, '该类任务强制流式输出'),
            h('div', { className: 'dmr-dim' }, 'prefer 顺序（主模型 → 降级）'),
            prefer.length === 0 ? h('div', { className: 'dmr-dim' }, '该任务类 prefer 为空' + (flagsDraft.strict_policy ? '（严格策略下会失败）' : '（会回退到清单内自动模型）')) :
              h('div', { className: 'dmr-chain-list' }, prefer.map((id, index) => h('div', { key: id, className: 'dmr-chain-row' },
                h('span', { className: 'dmr-mono' }, (index + 1) + '.'), h('span', { className: 'dmr-grow' }, modelLabel(allModels.find(m => m.id === id), labels) || id),
                h(Btn, { onClick: () => moveClassModel(name, index, -1), disabled: index === 0 || Boolean(busy), title: '上移' }, '↑'),
                h(Btn, { onClick: () => moveClassModel(name, index, 1), disabled: index === prefer.length - 1 || Boolean(busy), title: '下移' }, '↓'),
                h(Btn, { kind: 'danger', onClick: () => removeClassModel(name, id), disabled: Boolean(busy) }, '×')))),
            h('div', { className: 'dmr-actions' },
              h('select', { className: 'dmr-input', style: { maxWidth: '320px' }, value: '', onChange: e => { addClassModel(name, e.target.value); e.target.value = ''; } },
                h('option', { value: '' }, '＋ 添加模型到 prefer 链'), modelOpts.map(o => h('option', { key: o[0], value: o[0] }, o[1])))));
        }),
        h('div', { className: 'dmr-actions' },
          h('input', { className: 'dmr-input', style: { maxWidth: '220px' }, placeholder: '新任务类名（如 frontend-2）', value: newClass, onChange: e => setNewClass(e.target.value) }),
          h(Btn, { onClick: addTaskClass, disabled: Boolean(busy) }, '＋ 新建任务类'))
      ));

      cards.push(h(Card, {
        title: '派单与验收边界（DSH 原生优先 + 子智能体自动编排）',
        right: h(Btn, { kind: 'primary', onClick: () => saveOrch({
          enabled: Boolean(flagsDraft.enabled),
          strict_policy: Boolean(flagsDraft.strict_policy),
          native_selection_priority: Boolean(flagsDraft.native_selection_priority),
          respect_native_allowlist: Boolean(flagsDraft.respect_native_allowlist),
          apply_to_subagents: Boolean(flagsDraft.apply_to_subagents),
          respect_fork_inheritance: Boolean(flagsDraft.respect_fork_inheritance),
          demote_penalty: toNum(flagsDraft.demote_penalty, 0.15),
          context_budget: { max_subtask_input_tokens: Math.max(1, Math.round(toNum(flagsDraft.max_subtask_input_tokens, 6000))) },
        }, '派单边界已保存'), disabled: Boolean(busy) }, '保存边界配置'),
      },
        h('div', { className: 'dmr-hint' }, '这些开关决定插件与 DSH 原生 subagent / Agent Teams 的边界；默认配置优先尊重原生选择和原生允许名单。'),
        h('div', { className: 'dmr-grid-2' },
          h(Chk, { checked: Boolean(flagsDraft.enabled), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { enabled: v })) }, '启用编排器（子智能体任务类派单）'),
          h(Chk, { checked: Boolean(flagsDraft.apply_to_subagents), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { apply_to_subagents: v })) }, '自动编排子智能体（未绑定覆盖的子智能体）'),
          h(Chk, { checked: Boolean(flagsDraft.native_selection_priority), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { native_selection_priority: v })) }, '原生显式选模优先（父级指定 provider/model 时不覆盖）'),
          h(Chk, { checked: Boolean(flagsDraft.respect_native_allowlist), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { respect_native_allowlist: v })) }, '尊重原生 allowedModels 允许名单'),
          h(Chk, { checked: Boolean(flagsDraft.respect_fork_inheritance), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { respect_fork_inheritance: v })) }, 'fork 子智能体沿用原生继承路由（跳过自动派单）'),
          h(Chk, { checked: Boolean(flagsDraft.strict_policy), onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { strict_policy: v })) }, '严格策略（prefer 不可用时不再回退清单）'),
        ),
        h('div', { className: 'dmr-grid' },
          h(Field, { label: '连续失败降权分（0-1）' }, h(NumInput, { value: flagsDraft.demote_penalty, min: 0, max: 1, step: 0.05, onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { demote_penalty: v })) })),
          h(Field, { label: '子任务上下文预算（tokens）', hint: '派单模板 context_budget 使用该值' }, h(NumInput, { value: flagsDraft.max_subtask_input_tokens, min: 1, max: 1000000, step: 100, onChange: v => setFlagsDraft(prev => Object.assign({}, prev, { max_subtask_input_tokens: v })) })),
        ),
        h('div', { className: 'dmr-hint' }, '绑定说明：原生 subagent 显式指定优先；但为该 Agent 绑定 Agent 覆盖/策略时以策略为准。fork 子智能体不自动派单，显式覆盖仍生效。自动编排只作用于子智能体，顶层 Agent 仍走原路由。若 DSH 未暴露 subagentModelSelection 服务，允许名单检查会自动跳过。'),
      ));

      cards.push(h(Card, {
        title: '渐进扩缩与额度（只给建议，不自动创建/停止子智能体）',
        right: h(Btn, { kind: 'primary', onClick: () => saveOrch({ scaling: scalingDraft }, '扩缩配置已保存'), disabled: Boolean(busy) }, '保存扩缩配置'),
      },
        h('div', { className: 'dmr-hint' }, '扩缩是建议器：通过率≥threshold 且并行墙钟收益>threshold 才建议扩容；余额低于警戒线或失败率超限建议缩容。实际创建/停止由主智能体通过 DSH 原生工具执行。'),
        h('div', { className: 'dmr-grid' },
          h(Field, { label: '起始并发 start' }, h(NumInput, { value: scalingDraft.start, min: 1, max: 64, step: 1, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { start: v })) })),
          h(Field, { label: '扩容倍数 growth' }, h(NumInput, { value: scalingDraft.growth, min: 1, max: 8, step: 1, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { growth: v })) })),
          h(Field, { label: '并发上限 max_cap' }, h(NumInput, { value: scalingDraft.max_cap, min: 1, max: 64, step: 1, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { max_cap: v })) })),
          h(Field, { label: '硬上限占比 hard_cap_ratio' }, h(NumInput, { value: scalingDraft.hard_cap_ratio, min: 0, max: 1, step: 0.05, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { hard_cap_ratio: v })) })),
          h(Field, { label: '扩容通过率 pass_rate' }, h(NumInput, { value: scalingDraft.pass_rate, min: 0, max: 1, step: 0.05, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { pass_rate: v })) })),
          h(Field, { label: '失败率 fail_rate' }, h(NumInput, { value: scalingDraft.fail_rate, min: 0, max: 1, step: 0.05, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { fail_rate: v })) })),
          h(Field, { label: '低额度警戒 low_quota_ratio' }, h(NumInput, { value: scalingDraft.low_quota_ratio, min: 0, max: 1, step: 0.05, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { low_quota_ratio: v })) })),
          h(Field, { label: '墙钟收益阈值 wall_clock_gain' }, h(NumInput, { value: scalingDraft.wall_clock_gain_threshold, min: 0, max: 100, step: 0.1, onChange: v => setScalingDraft(prev => Object.assign({}, prev, { wall_clock_gain_threshold: v })) })),
        ),
        h('div', { className: 'dmr-dim' }, '建议并发计算（用于演练或人工判断）'),
        h('div', { className: 'dmr-grid' },
          h(Field, { label: '当前并发 current_agents' }, h(TextInput, { value: previewInput.current_agents, onChange: v => setPreviewInput(prev => Object.assign({}, prev, { current_agents: v })) })),
          h(Field, { label: '验收通过率 pass_rate（0-1）' }, h(TextInput, { value: previewInput.pass_rate, onChange: v => setPreviewInput(prev => Object.assign({}, prev, { pass_rate: v })) })),
          h(Field, { label: '连续失败 fail_streak' }, h(TextInput, { value: previewInput.fail_streak, onChange: v => setPreviewInput(prev => Object.assign({}, prev, { fail_streak: v })) })),
          h(Field, { label: '墙钟收益 wall_clock_gain' }, h(TextInput, { value: previewInput.wall_clock_gain, onChange: v => setPreviewInput(prev => Object.assign({}, prev, { wall_clock_gain: v })) })),
          h(Field, { label: '剩余额度比例（留空=用额度账）' }, h(TextInput, { value: previewInput.remaining_ratio, onChange: v => setPreviewInput(prev => Object.assign({}, prev, { remaining_ratio: v })) })),
        ),
        h('div', { className: 'dmr-actions' },
          h(Btn, { onClick: async () => {
            const body = {
              current_agents: toNum(previewInput.current_agents, (orch.scaling && orch.scaling.start) || 2),
              pass_rate: toNum(previewInput.pass_rate, 0.9),
              fail_streak: toNum(previewInput.fail_streak, 0),
              wall_clock_gain: toNum(previewInput.wall_clock_gain, 1.5),
            };
            if (String(previewInput.remaining_ratio).trim() !== '') body.remaining_ratio = toNum(previewInput.remaining_ratio, 0);
            const res = await post('/orchestrator/scaling/preview', body, '扩缩建议已生成');
            if (res && res.decision) setPreview(res.decision);
          }, disabled: Boolean(busy) }, '计算建议并发'),
          ledgerRatio !== null ? h('span', { className: 'dmr-dim' }, '额度账最短板：' + pct(ledgerRatio)) : h('span', { className: 'dmr-dim' }, '额度账未录入，按无额度约束计算'),
        ),
        preview ? h('div', { className: 'dmr-banner' },
          h('span', { className: 'dmr-strong' }, '建议：' + (SCALING_ACTION_LABELS[preview.action] || preview.action)),
          h('span', null, ' → ' + preview.agents + ' 个并行子智能体；' + preview.reason)) : null,
      ));

      cards.push(h(Card, {
        title: '额度账（手动录入 / 本地估算）',
        right: h('div', { className: 'dmr-actions' },
          h(Btn, { onClick: addLedgerRow, disabled: Boolean(busy) || !newLedgerModel }, '＋ 添加额度行'),
          h(Btn, { kind: 'primary', onClick: () => saveOrch({ ledger: ledgerDraft }, '额度账已保存'), disabled: Boolean(busy) }, '保存额度账')),
      },
        h('div', { className: 'dmr-hint' }, 'DSH 不提供各 API 的账户余额/到期日接口，因此本表必须手动维护，仅用于额度提醒与扩缩建议，不代表真实账户余额。最短板 = 所有行 remaining/initial 的最小值。'),
        h('div', { className: 'dmr-actions' },
          h('select', { className: 'dmr-input', style: { maxWidth: '320px' }, value: newLedgerModel, onChange: e => setNewLedgerModel(e.target.value) },
            modelOpts.map(o => h('option', { key: o[0], value: o[0] }, o[1]))),
          h('span', { className: 'dmr-dim' }, ledgerRatio === null ? '当前未填写剩余/初始额度' : '最短板 ' + pct(ledgerRatio))),
        ledgerDraft.length === 0 ? h('div', { className: 'dmr-dim' }, '额度账为空。选择模型后点「添加额度行」。') :
          h('div', { className: 'dmr-table-wrap' }, h('table', { className: 'dmr-table' },
            h('thead', null, h('tr', null, ['模型 / 接口', '类型', '剩余', '初始', '到期日', '备注', ''].map((title, i) => h('th', { key: i }, title)))),
            h('tbody', null, ledgerDraft.map((row, index) => {
              const update = patch => setLedgerDraft(prev => prev.map((item, i) => i === index ? Object.assign({}, item, patch) : item));
              const m = allModels.find(item => item.id === row.id);
              return h('tr', { key: row.id },
                h('td', null, modelLabel(m, labels) || row.label || row.id),
                h('td', null, h(Select, { value: row.kind || 'cny', options: [['cny', '人民币'], ['tokens', 'tokens']], onChange: v => update({ kind: v }) })),
                h('td', null, h(NumInput, { value: row.remaining, min: 0, step: 1, onChange: v => update({ remaining: v }) })),
                h('td', null, h(NumInput, { value: row.initial, min: 0, step: 1, onChange: v => update({ initial: v }) })),
                h('td', null, h(TextInput, { value: row.expires || '', placeholder: 'YYYY-MM-DD', onChange: v => update({ expires: v }) })),
                h('td', null, h(TextInput, { value: row.note || '', placeholder: '备注', onChange: v => update({ note: v }) })),
                h('td', null, h(Btn, { kind: 'danger', onClick: () => setLedgerDraft(prev => prev.filter((_, i) => i !== index)) }, '删除')));
            })))),
      ));

      cards.push(h(Card, {
        title: '能力矩阵（实测覆盖，不把榜单猜测当质量）',
        right: h('div', { className: 'dmr-actions' },
          h(Btn, { onClick: fillMatrixFromFeedback, disabled: Boolean(busy) }, '带入任务类模型 / 反馈样本'),
          h(Btn, { kind: 'primary', onClick: () => saveOrch({ capability_matrix: matrixDraft }, '能力矩阵已保存'), disabled: Boolean(busy) }, '保存能力矩阵')),
      },
        h('div', { className: 'dmr-hint' }, 'quality（0-1）、latency_ms、cost（单次人民币）、success_rate 会覆盖编排器评分基线；EMA 样本仍优先于基线。samples 用于标识实测样本量。留空表示沿用模型注册表基线。'),
        h('div', { className: 'dmr-actions' },
          h('select', { className: 'dmr-input', style: { maxWidth: '320px' }, value: newMatrixModel, onChange: e => setNewMatrixModel(e.target.value) },
            modelOpts.map(o => h('option', { key: o[0], value: o[0] }, o[1]))),
          h(Btn, { onClick: addMatrixRow, disabled: Boolean(busy) || !newMatrixModel }, '＋ 添加模型行')),
        Object.keys(matrixDraft).length === 0 ? h('div', { className: 'dmr-dim' }, '能力矩阵为空。可从任务类模型带入，或手动添加模型行。') :
          h('div', { className: 'dmr-table-wrap' }, h('table', { className: 'dmr-table' },
            h('thead', null, h('tr', null, ['模型', 'quality', 'latency_ms', 'cost', 'success_rate', 'samples', '备注', ''].map((title, i) => h('th', { key: i }, title)))),
            h('tbody', null, Object.keys(matrixDraft).map(id => {
              const row = matrixDraft[id] || {};
              const m = allModels.find(item => item.id === id);
              const update = patch => setMatrixDraft(prev => Object.assign({}, prev, { [id]: Object.assign({}, prev[id] || {}, patch) }));
              return h('tr', { key: id },
                h('td', null, modelLabel(m, labels) || id),
                h('td', null, h(NumInput, { value: row.quality == null ? '' : row.quality, min: 0, max: 1, step: 0.05, onChange: v => update({ quality: v }) })),
                h('td', null, h(NumInput, { value: row.latency_ms == null ? '' : row.latency_ms, min: 0, step: 50, onChange: v => update({ latency_ms: v }) })),
                h('td', null, h(NumInput, { value: row.cost == null ? '' : row.cost, min: 0, step: 0.01, onChange: v => update({ cost: v }) })),
                h('td', null, h(NumInput, { value: row.success_rate == null ? '' : row.success_rate, min: 0, max: 1, step: 0.05, onChange: v => update({ success_rate: v }) })),
                h('td', null, h(NumInput, { value: row.samples == null ? '' : row.samples, min: 0, step: 1, onChange: v => update({ samples: v }) })),
                h('td', null, h(TextInput, { value: row.note || '', placeholder: '来源/备注', onChange: v => update({ note: v }) })),
                h('td', null, h(Btn, { kind: 'danger', onClick: () => setMatrixDraft(prev => { const next = Object.assign({}, prev); delete next[id]; return next; }) }, '删除')));
            })))),
      ));

      cards.push(h(Card, {
        title: '派单 / 回执模板（可复制给主智能体与子智能体）',
        right: h(Btn, { kind: 'primary', onClick: () => saveOrch({
          dispatch_template: templateDraft.dispatch,
          receipt_template: templateDraft.receipt,
        }, '派单 / 回执模板已保存'), disabled: Boolean(busy) }, '保存模板'),
      },
        h('div', { className: 'dmr-hint' }, '模板是提示词契约，不会自动替代 DSH 原生工具参数。占位符使用 {{name}}；主智能体派单时把 assigned_model / fallback_chain 写成已选模型，子智能体按回执返回证据与置信度，验收仍由主智能体判定。'),
        h('div', { className: 'dmr-grid-2' },
          h(Field, { label: '主智能体 → 子智能体（派单模板）' },
            h('textarea', { className: 'dmr-input', rows: 10, value: templateDraft.dispatch, onChange: e => setTemplateDraft(prev => Object.assign({}, prev, { dispatch: e.target.value })) }),
            h('div', { className: 'dmr-actions' }, h(Btn, { onClick: () => { try { if (typeof navigator !== 'undefined' && navigator.clipboard) navigator.clipboard.writeText(templateDraft.dispatch); } catch (e) { /* ignore */ } } }, '复制派单模板'))),
          h(Field, { label: '子智能体 → 主智能体（回执模板）' },
            h('textarea', { className: 'dmr-input', rows: 10, value: templateDraft.receipt, onChange: e => setTemplateDraft(prev => Object.assign({}, prev, { receipt: e.target.value })) }),
            h('div', { className: 'dmr-actions' }, h(Btn, { onClick: () => { try { if (typeof navigator !== 'undefined' && navigator.clipboard) navigator.clipboard.writeText(templateDraft.receipt); } catch (e) { /* ignore */ } } }, '复制回执模板'))),
        ),
      ));

      cards.push(h(Card, {
        title: '编排审核（A 路由 / B 预算 / C 降级 / D 验收 / E 反馈）',
        right: h('div', { className: 'dmr-actions' },
          h(Btn, { onClick: () => post('/orchestrator/audit', {}, '审核已刷新'), disabled: Boolean(busy) }, busy ? '审核中…' : '重新审核')),
      },
        h('div', { className: 'dmr-hint' }, '审核基于当前 decisions.jsonl、feedback.json、额度账与统计。日志缺少字段时会明确标「不可核对」，不会伪造成 PASS；A/B/C/D 任一 FAIL 打回，仅 E 类 FAIL 为有条件通过。'),
        !audit ? h('div', { className: 'dmr-dim' }, '暂无审核结果。点击「重新审核」。') : h('div', { className: 'dmr-stack' },
          h('div', { className: 'dmr-banner' },
            h('span', { className: 'dmr-strong' }, '结论：' + audit.verdict),
            h('span', { className: 'dmr-dim' }, '　PASS ' + audit.summary.pass + ' · FAIL ' + audit.summary.fail + ' · 不可核对 ' + audit.summary.unverifiable)),
          h('div', { className: 'dmr-table-wrap' }, h('table', { className: 'dmr-table' },
            h('thead', null, h('tr', null, ['检查项', '名称', '结果', '证据 / 说明'].map((title, i) => h('th', { key: i }, title)))),
            h('tbody', null, audit.findings.map(item => h('tr', { key: item.code },
              h('td', { className: 'dmr-mono' }, item.code),
              h('td', null, item.label),
              h('td', { className: item.status === 'PASS' ? 'dmr-ok' : item.status === 'FAIL' ? 'dmr-bad' : 'dmr-dim' }, item.status === 'UNVERIFIABLE' ? '不可核对' : item.status),
              h('td', null, item.detail)))))),
        ),
      ));

      // __ORCH_CARDS__
      return h('div', { className: 'dmr-stack' }, cards);
    }

    /* ------------------------------------------------ Simplified top-level tabs */
    function ModelsKeysTab(props) {
      return h('div', { className: 'dmr-stack' },
        h(SecretManager, props),
        h(ModelsTab, props));
    }
    function RoutingTab(props) {
      return h('div', { className: 'dmr-stack' },
        h(RulesTab, props),
        h(Fold, { title: '任务链排序（高级）', open: false }, h(ChainsTab, props)),
        h(Fold, { title: '权重与评分（高级）', open: false }, h(WeightsTab, props)));
    }
    function AgentsTab(props) {
      return h('div', { className: 'dmr-stack' },
        h(PoliciesTab, props),
        h(Fold, { title: 'Agent 覆盖（高级）', open: false }, h(OverridesTab, props)),
        h(Fold, { title: '子智能体编排（高级）', open: false }, h(OrchestrationTab, props)));
    }
    function MonitorHubTab(props) {
      return h('div', { className: 'dmr-stack' },
        h(MonitorTab, props),
        h(Fold, { title: '协同与容错（高级）', open: false }, h(CollabTab, props)));
    }

    /* ------------------------------------------------ Panel root */
    function MultiRouterPanel() {
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [busy, setBusy] = useState('');
      const [tab, setTab] = useState('models');
      const load = useCallback(async () => {
        setBusy('load'); setError('');
        try {
          const res = await fetch(API + '/state', { credentials: 'same-origin' });
          let json = null;
          try { json = await res.json(); } catch (e) { json = null; }
          if (!res.ok || !json || json.ok === false) throw new Error((json && json.error) || ('HTTP ' + res.status));
          setData(json);
        } catch (e) { setError(String((e && e.message) || e)); } finally { setBusy(''); }
      }, []);
      useEffect(() => { load(); }, [load]);
      const post = useCallback(async (path, body, okMsg) => {
        setBusy(path); setError(''); setNotice('');
        try {
          const res = await fetch(API + path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
          let json = null;
          try { json = await res.json(); } catch (e) { json = null; }
          if (!res.ok || (json && json.ok === false)) throw new Error((json && json.error) || ('请求失败 HTTP ' + res.status));
          let updated = false;
          if (json && json.state && json.state.config) { setData(json.state); updated = true; }
          else if (json && json.config) { setData(json); updated = true; }
          if (!updated) await load();
          if (json && json.result) {
            const r = json.result;
            if (r.ok) setNotice((okMsg || '测试') + '：通过，耗时 ' + r.latencyMs + 'ms');
            else setError((okMsg || '测试') + '失败：' + (r.error || r.errorCode || '未知错误'));
          } else {
            setNotice(okMsg || '已保存，立即生效');
          }
          return json;
        } catch (e) { setError(String((e && e.message) || e)); return null; } finally { setBusy(''); }
      }, [load]);
      if (!data) {
        return h('div', { className: 'dmr-page' }, h('style', null, CSS),
          h('h3', null, '多模型路由与协同'),
          error ? h('div', { className: 'dmr-banner dmr-banner-error' }, '读取状态失败：' + error + ' ', h(Btn, { onClick: load }, '重试'))
            : h('div', { className: 'dmr-dim' }, '正在读取路由状态…'));
      }
      const tabs = PANEL_TABS;
      const bodies = {
        models: h(ModelsKeysTab, { data, post, busy, reload: load }),
        routing: h(RoutingTab, { data, post, busy }),
        agents: h(AgentsTab, { data, post, busy }),
        monitor: h(MonitorHubTab, { data, post, busy }),
      };
      return h('div', { className: 'dmr-page' }, h('style', null, CSS),
        h('div', { className: 'dmr-head' },
          h('div', null, h('h3', null, '多模型路由与协同'), h('div', { className: 'dmr-dim' }, 'v' + data.version + ' · 数据目录 ' + ((data.meta && data.meta.dataDir) || ''))),
          h('div', { className: 'dmr-actions' },
            h(Btn, { onClick: load, disabled: Boolean(busy) }, busy === 'load' ? '刷新中…' : '刷新'),
            h(Chk, { checked: data.enabled !== false, disabled: Boolean(busy), onChange: v => post('/config', { patch: { enabled: v } }, v ? '路由接管已启用' : '路由接管已停用（所有请求沿用 DSH 默认模型）') }, data.enabled !== false ? '路由接管已启用' : '路由接管已停用'))),
        error ? h('div', { className: 'dmr-banner dmr-banner-error' }, '操作失败：' + error) : null,
        notice ? h('div', { className: 'dmr-banner dmr-banner-ok' }, notice) : null,
        busy && busy !== 'load' ? h('div', { className: 'dmr-banner' }, '处理中…') : null,
        h('div', { className: 'dmr-tabs' }, tabs.map(([id, label]) => h('button', { key: id, type: 'button', className: 'dmr-tab' + (tab === id ? ' dmr-tab-active' : ''), onClick: () => { setTab(id); setNotice(''); setError(''); } }, label))),
        h('div', { className: 'dmr-body' }, bodies[tab]));
    }

    // DSH Plugins page (sidebar → 插件): shown on the package page and on the
    // row's own configuration page. `summary` is the one-liner the row list
    // uses when the package carries no description.
    function PluginConfigPage(props) {
      if (props && props.view === 'summary') {
        return '多模型路由与协同：按任务类型、权重、规则与 Agent 覆盖选模型，支持 API 可调用模型探测、子智能体多模型编排、审核与成本统计。';
      }
      return h(MultiRouterPanel, { embedded: !!(props && props.view === 'page') });
    }

    const inject = ['slots'];
    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'dsh-multi-router',
        order: 46,
        label: () => '多模型路由',
      }, MultiRouterPanel)), 'dsh-multi-router: settings panel');
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE_NAME,
      }, PluginConfigPage)), 'dsh-multi-router: bundle config page');
      ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: PACKAGE_NAME + '#' + ROW_ID,
      }, PluginConfigPage)), 'dsh-multi-router: row config page');
    }

    exports.MultiRouterPanel = MultiRouterPanel;
    exports.PluginConfigPage = PluginConfigPage;
    exports.__tabs = { ModelsTab, WeightsTab, ChainsTab, PoliciesTab, OverridesTab, RulesTab, CollabTab, MonitorTab, OrchestrationTab, SecretManager, ModelsKeysTab, RoutingTab, AgentsTab, MonitorHubTab };
    exports.__panelTabs = PANEL_TABS;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
