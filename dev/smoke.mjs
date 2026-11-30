/**
 * Integration smoke test: runs the real service worker under a mocked
 * `chrome` API and exercises the full message → queue → cache → verdict flow.
 *
 *   node dev/smoke.mjs
 */

let messageHandler = null;

// Mock upstream OpenRouter before the service worker imports so we can test
// both OpenRouter providers without network access.
const chatCalls = [];
const decisionsCalls = [];

const jsonResponse = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (url, opts) => {
  const u = String(url);

  if (u.includes('/api/alpha/decisions')) {
    decisionsCalls.push(JSON.parse(opts.body));
    return jsonResponse({
      id: 'gen-smoke-decisions',
      model: 'typesafe/jev-1.13-20260917',
      answers: {
        work_shown: { type: 'noul', noul: 0.04 },
        image_crafted: { type: 'noul', noul: 0.96 },
        stat_farming: { type: 'noul', noul: 0.85 },
        grandiose_claims: { type: 'noul', noul: 0.95 },
        technical_specifics: { type: 'noul', noul: 0.02 },
        headline_larp: { type: 'noul', noul: 0.9 },
        headline_supported: { type: 'noul', noul: 0.05 },
        is_ai_written: { type: 'noul', noul: 0.3 },
        verifiable_story: { type: 'noul', noul: 0.05 },
        borrowed_content: { type: 'noul', noul: 0.3 },
        virtue_performance: { type: 'noul', noul: 0.1 },
        news_report: { type: 'noul', noul: 0.05 },
        is_narrative: { type: 'noul', noul: 0.2 },
        plain_update: { type: 'noul', noul: 0.05 },
        sensitive_context: { type: 'noul', noul: 0.02 },
        is_satire: { type: 'noul', noul: 0.02 },
        manufactured_villain: { type: 'noul', noul: 0.02 },
        humblebrag: { type: 'noul', noul: 0.02 },
        basking: { type: 'noul', noul: 0.02 },
        larp_intensity: {
          type: 'score',
          score: 3.6,
          probabilities: { 0: 0, 1: 0.05, 2: 0.1, 3: 0.5, 4: 0.35 },
          confidence: 0.8,
        },
      },
      usage: { input_tokens: 420, output_tokens: 30 },
    });
  }

  if (u.includes('/api/v1/chat/completions')) {
    chatCalls.push(JSON.parse(opts.body));
    return jsonResponse({
      id: 'gen-smoke',
      model: 'deepseek/deepseek-v4-flash',
      choices: [
        {
          message: {
            content: JSON.stringify({
              work_shown: 0.05,
              image_crafted: 0.95,
              stat_farming: 0.8,
              grandiose_claims: 0.9,
              technical_specifics: 0.05,
              headline_larp: 0.9,
              headline_supported: 0.05,
              is_ai_written: 0.4,
              verifiable_story: 0.05,
              borrowed_content: 0.3,
              virtue_performance: 0.1,
              news_report: 0.05,
              is_narrative: 0.2,
              plain_update: 0.05,
              sensitive_context: 0.02,
              is_satire: 0.02,
              manufactured_villain: 0.02,
              humblebrag: 0.02,
              basking: 0.02,
              larp_intensity: 3.5,
            }),
          },
        },
      ],
      usage: { prompt_tokens: 500, completion_tokens: 90 },
    });
  }

  throw new Error(`unexpected fetch in smoke test: ${url}`);
};

const store = new Map();

globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => {
        const keys =
          typeof key === 'string' ? [key] : Array.isArray(key) ? key : Object.keys(key || {});
        const out = {};
        for (const k of keys) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
      remove: async (key) => {
        for (const k of [].concat(key)) store.delete(k);
      },
    },
    onChanged: { addListener: () => {} },
  },
  tabs: { query: async () => [], sendMessage: async () => {} },
  runtime: {
    id: 'smoke',
    getURL: (path) => `chrome-extension://smoke/${path}`,
    onMessage: {
      addListener: (fn) => {
        messageHandler = fn;
      },
    },
  },
};

await import('../background/service-worker.js');

if (!messageHandler) throw new Error('service worker never registered a message handler');

function call(message) {
  return new Promise((resolve) => {
    messageHandler(message, { id: 'smoke', url: 'chrome-extension://smoke/ui/popup.html' }, resolve);
  });
}

let failures = 0;
function check(name, condition, extra = '') {
  const mark = condition ? 'PASS' : 'FAIL';
  if (!condition) failures++;
  console.log(`${mark} ${name}${extra ? `  — ${extra}` : ''}`);
}

const COFFEE = {
  urn: 'urn:li:activity:1',
  post_text:
    'I bought a lukewarm coffee this morning. The barista said the machine was slow. That\'s when I realized — leadership is brewing. Agree?',
  author_headline: 'Founder | Speaker',
  isPromoted: false,
};

const HEADLINE_COSTUME = {
  urn: 'urn:li:activity:2',
  post_text:
    'We scaled to 40 million users in 3 weekends with our AI platform. The engineering team is unstoppable.',
  author_headline: 'Visionary | Disruptor | Keynote Speaker',
  isPromoted: false,
};

const SHORT = { urn: 'urn:li:activity:3', post_text: 'Congrats!', author_headline: '', isPromoted: false };

const AD = { urn: 'urn:li:activity:4', post_text: 'Buy our thing. '.repeat(10), author_headline: 'Vendor', isPromoted: true };

const WIRE_SHARE = {
  urn: 'urn:li:activity:5',
  post_text:
    'BREAKING: According to a Reuters report, regulators fined the company €600M in an antitrust ruling announced on Tuesday. The filing shows regulators cited exclusivity clauses with cloud customers. Full story: https://www.reuters.com/technology/eu-antitrust-fine',
  author_headline: 'Industry Analyst',
  isPromoted: false,
};

// 1. Settings round-trip
let res = await call({ type: 'SET_SETTINGS', patch: { provider: 'mock', sensitivity: 1.5 } });
check('SET_SETTINGS', res.ok && res.settings.provider === 'mock');
res = await call({ type: 'GET_SETTINGS' });
check('GET_SETTINGS reads back persisted settings', res.ok && res.settings.provider === 'mock');

// 2. Analysis through the queue (mock provider = heuristics path)
res = await call({ type: 'ANALYZE_POST', post: COFFEE });
const coffeeLabel = res.verdict?.label;
check('ANALYZE_POST returns a verdict', res.ok && Boolean(res.verdict), res.verdict?.label);
check('coffee parable → LARP', res.verdict?.kind === 'larp' && res.verdict?.label === 'LARP', `${res.verdict?.label} ${res.verdict?.pct}%`);
check('coffee parable is shown at default sensitivity', res.show === true);

res = await call({ type: 'ANALYZE_POST', post: HEADLINE_COSTUME });
check('tech-larp + costume headline → LARP', res.verdict?.kind === 'larp' && res.verdict?.label === 'LARP', `${res.verdict?.label} ${res.verdict?.pct}%`);
check('tech-larp + costume headline is shown', res.show === true, `${res.verdict?.pct}%`);

// News relief: a relayed report is exempt from the persona/borrowed signals
res = await call({ type: 'ANALYZE_POST', post: WIRE_SHARE });
check('relayed news report → genuine (exempt)', res.verdict?.kind === 'genuine', `${res.verdict?.label} intensity ${res.verdict?.score}`);
check('relayed news report is hidden by default (no REAL badge)', res.show === false);
check('relayed news report tooltip mentions the relief', String(res.verdict?.details?.join(' ')).includes('Relayed report'));

// 3. Cache: second call is a hit, same verdict
const again = await call({ type: 'ANALYZE_POST', post: COFFEE });
check('cache hit on repeat post', again.ok && again.cached === true);
check('cached verdict is identical', again.verdict?.label === coffeeLabel);

// 4. Sensitivity filtering (cached verdict, no re-analysis)
await call({ type: 'SET_SETTINGS', patch: { sensitivity: 4 } });
const hidden = await call({ type: 'ANALYZE_POST', post: COFFEE });
check('high sensitivity hides mild larp', hidden.ok && hidden.show === false);
await call({ type: 'SET_SETTINGS', patch: { sensitivity: 1.5 } });

// 5. Edge cases
res = await call({ type: 'ANALYZE_POST', post: SHORT });
check('short post → no verdict', res.ok && res.verdict === null);
res = await call({ type: 'ANALYZE_POST', post: AD });
check('promoted post → SPONSORED, no analysis', res.ok && res.verdict?.role === 'sponsored' && res.show === true);

// 6. Stats + cache persistence
await new Promise((r) => setTimeout(r, 1800)); // let the debounced cache persist
res = await call({ type: 'GET_STATS' });
check('stats report cached verdicts', res.ok && res.stats.cacheSize >= 2, `cacheSize=${res.stats.cacheSize}`);
check('verdict cache persisted to storage', store.has('larp_verdict_cache'));

// 7. Clear cache
res = await call({ type: 'CLEAR_CACHE' });
const after = await call({ type: 'GET_STATS' });
check('CLEAR_CACHE empties the cache', res.ok && after.stats.cacheSize === 0);

// 8. Test-provider message
res = await call({ type: 'TEST_PROVIDER' });
check('TEST_PROVIDER returns a verdict preview', res.ok && Boolean(res.verdict), res.verdict?.label);

// 9. OpenRouter — Jev via the alpha Decisions API (mocked fetch)
const DECISIONS_POST = {
  urn: 'urn:li:activity:9',
  post_text:
    'We processed 2 billion events and hit 50M users in three weekends. Our AI platform is unstoppable. The vision is everything.',
  author_headline: 'Visionary | Disruptor | Keynote Speaker',
  isPromoted: false,
};

await call({ type: 'SET_SETTINGS', patch: { provider: 'openrouter', openrouterApiKey: 'sk-or-test', model: '' } });
res = await call({ type: 'ANALYZE_POST', post: DECISIONS_POST });
check('Decisions API returns a composed verdict', res.ok && res.verdict?.label === 'LARP', `${res.verdict?.label} ${res.verdict?.pct}%`);
check('Decisions request went to /api/alpha/decisions', decisionsCalls.length === 1);
check('Decisions request used typesafe/jev-1.13 by default', decisionsCalls[0]?.model === 'typesafe/jev-1.13', decisionsCalls[0]?.model);
check('Decisions request carries state and the full question set', Boolean(decisionsCalls[0]?.state?.post_text) && Boolean(decisionsCalls[0]?.questions?.larp_intensity));
check('Decisions verdict keeps Jev-native confidence', res.verdict?.pct >= 90, `pct=${res.verdict?.pct}`);

// Model leak guard: a chat-style model id must not be sent to the Decisions router
await call({ type: 'SET_SETTINGS', patch: { provider: 'openrouter', openrouterApiKey: 'sk-or-test', model: 'jev-latest' } });
await call({ type: 'ANALYZE_POST', post: { ...DECISIONS_POST, post_text: DECISIONS_POST.post_text + ' More.' } });
check('slash-less model id falls back to typesafe/jev-1.13', decisionsCalls[1]?.model === 'typesafe/jev-1.13', decisionsCalls[1]?.model);

// 10. OpenRouter — chat-model estimate provider (mocked fetch)
const CHAT_POST = {
  urn: 'urn:li:activity:10',
  post_text:
    'We processed 2 billion events and hit 50M users in three weekends. AI platform unstoppable. The vision is everything, always.',
  author_headline: 'Visionary | Disruptor | Keynote Speaker',
  isPromoted: false,
};

await call({ type: 'SET_SETTINGS', patch: { provider: 'openrouter-chat', openrouterApiKey: 'sk-or-test', model: '' } });
res = await call({ type: 'ANALYZE_POST', post: CHAT_POST });
check('chat estimate returns a composed verdict', res.ok && res.verdict?.label === 'LARP', `${res.verdict?.label} ${res.verdict?.pct}%`);
check('chat request used the chat default model', chatCalls[0]?.model === 'deepseek/deepseek-v4-flash', chatCalls[0]?.model);
check('chat request used json_schema response format', chatCalls[0]?.response_format?.type === 'json_schema');
check('chat request includes every taxonomy question in the prompt', String(chatCalls[0]?.messages?.[0]?.content).includes('larp_intensity'));

// --- Strong tells: bait and slop floor the score past the bonus cap ---------
const { composeVerdict, shouldShow } = await import('../lib/verdict.js');
const { REQUIRED_NOULS } = await import('../lib/questions.js');
const answersWith = (overrides, intensity = 0.5) => {
  const answers = Object.fromEntries(REQUIRED_NOULS.map((id) => [id, { type: 'noul', noul: 0.1 }]));
  for (const [id, v] of Object.entries(overrides)) answers[id] = { type: 'noul', noul: v };
  answers.larp_intensity = { type: 'score', score: intensity, probabilities: { 0: 0.6, 1: 0.4 } };
  return answers;
};
const showDefault = (v) => shouldShow(v, { sensitivity: 1.5 });

const bait = composeVerdict(answersWith({ stat_farming: 0.9 }), { source: 'jev' });
check('strong engagement bait → LARP shown at default sensitivity', bait?.kind === 'larp' && showDefault(bait), `${bait?.kind} ${bait?.score}`);
const slop = composeVerdict(answersWith({ is_ai_written: 0.9 }), { source: 'jev' });
check('AI slop with no work shown → LARP shown at default sensitivity', slop?.kind === 'larp' && showDefault(slop), `${slop?.kind} ${slop?.score}`);
const bland = composeVerdict(answersWith({ is_ai_written: 0.9, work_shown: 0.9 }), { source: 'jev' });
check('generic phrasing over real work is not floored', bland?.score < 3, `${bland?.kind} ${bland?.score}`);
const askForHelp = composeVerdict(answersWith({ stat_farming: 0.9, sensitive_context: 0.9 }), { source: 'jev' });
check('hardship post keeps its exemption despite bait', askForHelp?.kind === 'genuine', `${askForHelp?.kind} ${askForHelp?.score}`);
const humble = composeVerdict(answersWith({ humblebrag: 0.9 }, 1), { source: 'jev' });
check('humblebrag with nothing shown → LARP', humble?.kind === 'larp' && humble.details.some((d) => d.startsWith('Humblebrag')), `${humble?.kind} ${humble?.score}`);
const bask = composeVerdict(answersWith({ basking: 0.9 }, 1), { source: 'jev' });
check('name-dropping with no work shown → LARP', bask?.kind === 'larp', `${bask?.kind} ${bask?.score}`);
const baskWithWork = composeVerdict(answersWith({ basking: 0.9, work_shown: 0.9 }, 0.5), { source: 'jev' });
check('naming a real employer over real work stays REAL', baskWithWork?.kind === 'genuine', `${baskWithWork?.kind} ${baskWithWork?.score}`);
const costumeOverWork = composeVerdict(answersWith({ work_shown: 0.88, image_crafted: 0.17, headline_larp: 0.91, headline_supported: 0.17 }, 2), { source: 'jev' });
check('costume headline over real work stays REAL', costumeOverWork?.kind === 'genuine' && costumeOverWork.details.some((d) => d.includes('early-career')), `${costumeOverWork?.kind} ${costumeOverWork?.score}`);
const costumeOverNothing = composeVerdict(answersWith({ work_shown: 0.1, image_crafted: 0.6, headline_larp: 0.9, headline_supported: 0.1 }, 1.5), { source: 'jev' });
check('costume headline over an empty post is LARP', costumeOverNothing?.kind === 'larp', `${costumeOverNothing?.kind} ${costumeOverNothing?.score}`);
check('coin-flip LARP verdicts are hidden', !shouldShow({ kind: 'larp', pct: 45, score: 2.2 }, { sensitivity: 1.5 }));
const newsWarm = composeVerdict(answersWith({ news_report: 1.0, image_crafted: 0.4, work_shown: 0 }, 0.6), { source: 'jev' });
check('relayed news with mild selfFocus stays REAL (persona damped by newsRelief)', newsWarm?.kind === 'genuine', `${newsWarm?.kind} ${newsWarm?.score}`);
const satireMock = composeVerdict(answersWith({ is_satire: 0.9, image_crafted: 0.9, work_shown: 0 }, 3.0), { source: 'jev' });
check('satire exemption keeps high REAL confidence despite image_crafted', satireMock?.kind === 'genuine' && satireMock.pct >= 85, `${satireMock?.label} ${satireMock?.pct}%`);
const midBait = composeVerdict(answersWith({ stat_farming: 0.7 }, 1.0), { source: 'jev' });
check('stat_farming in (0.6, 0.8] emits only one bait detail line', midBait?.details.filter((d) => /engagement bait/i.test(d)).length === 1, midBait?.details.join(' | '));
const midAi = composeVerdict(answersWith({ is_ai_written: 0.8, work_shown: 0.4 }, 1.0), { source: 'jev' });
check('template-like writing emits only one AI/phrasing detail line', midAi?.details.filter((d) => /template-like|generic phrasing/i.test(d)).length === 1, midAi?.details.join(' | '));
const { analyzeHeuristically } = await import('../lib/heuristics.js');
const h = analyzeHeuristically({ post_text: 'So exhausted from all the keynotes this month. Grateful, but my voice is gone. Who else is running on fumes?', author_headline: '' });
check('heuristics flag a complaint-based humblebrag', h?.answers?.humblebrag?.noul > 0.7, String(h?.answers?.humblebrag?.noul));
const statFarming = (post_text) => analyzeHeuristically({ post_text, author_headline: '' }).answers.stat_farming.noul;
check('"customer interviews" is not view-farming', statFarming('We ran 30 customer interviews and rewrote onboarding around them.') === 0);
check('"reached out" is not reach-farming', statFarming('A former colleague reached out and I joined their team.') === 0);
check('real follower bragging still counts', statFarming('Just crossed 10,000 followers and 2M impressions this year.') > 0);

console.log(failures === 0 ? '\nAll smoke tests passed.' : `\n${failures} smoke test(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
