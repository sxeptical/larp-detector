/**
 * Dev harness: run the heuristics → verdict pipeline over sample posts,
 * no browser and no API key needed.
 *
 *   node dev/preview.mjs            # heuristics only
 *   TYPESAFE_API_KEY=... node dev/preview.mjs --live   # hit the real Jev API
 *
 * The point is to sanity-check the taxonomy BEFORE loading the extension and
 * to see how verdict composition reacts to the answer shapes.
 *
 * Every sample carries its expected label (REAL or LARP), and a mismatch
 * fails the run, so threshold drift in verdict.js or heuristics.js shows up
 * in `npm test`. With --live the same labels are checked against the model.
 */

import { analyzeHeuristically } from '../lib/heuristics.js';
import { composeVerdict, shouldShow } from '../lib/verdict.js';
import { callJev } from '../lib/jev-client.js';

const LIVE = process.argv.includes('--live');
const USE_OPENROUTER_CHAT = process.argv.includes('--openrouter-chat');
const USE_OPENROUTER = !USE_OPENROUTER_CHAT && process.argv.includes('--openrouter');
const PROVIDER = USE_OPENROUTER_CHAT ? 'openrouter-chat' : USE_OPENROUTER ? 'openrouter' : 'typesafe';
const settings = {
  provider: PROVIDER,
  apiKey: process.env.TYPESAFE_API_KEY || '',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  model: process.env.MODEL || '',
};
const hasLiveKey = PROVIDER.startsWith('openrouter')
  ? Boolean(settings.openrouterApiKey)
  : Boolean(settings.apiKey);

const SAMPLES = [
  {
    label: 'coffee parable',
    expect: 'LARP',
    post_text:
      "I bought a lukewarm coffee this morning.\n\nThe barista looked at me and said: 'Sorry, the machine is slow today.'\n\nThat's when I realized — leadership is the same. Slow is not broken. Slow is brewing.\n\nAgree?",
    author_headline: 'Founder | Speaker | Coffee Enthusiast',
  },
  {
    label: 'tech larp',
    expect: 'LARP',
    post_text:
      "We just scaled to 50 MILLION users in 3 weekends. My AI startup processed 2 billion events yesterday. Shipped 47 features this week. The team is unstoppable. 🚀",
    author_headline: 'Visionary Founder | Disruptor | Keynote Speaker | Top Voice',
  },
  {
    label: 'real engineer',
    expect: 'REAL',
    post_text:
      "We shaved 400ms off our p99 checkout latency. Root cause: a postgres query doing a sequential scan on a table that grew past 40M rows. Fix was a compound index plus moving a pathological join into a materialized view. Benchmarks + the migration notes are in the repo: https://github.com/example/pr-218",
    author_headline: 'Staff Engineer at a logistics company',
  },
  {
    label: 'influencer flex',
    expect: 'LARP',
    post_text:
      "I'm thrilled to announce I've crossed 100,000 followers on LinkedIn! 🎉\n\nWhen I started posting, I had 0.\n\nHere's what I learned:\n- Consistency is everything\n- Serve value before you ask\n- Engage with your community\n- Show up daily\n\nThank you all ❤️",
    author_headline: 'LinkedIn Top Voice | Content Creator | Mentor',
  },
  {
    label: 'grind martyr',
    expect: 'LARP',
    post_text:
      "I woke up at 4am for the 400th day in a row. I missed my daughter's recital to close a deal. The grind doesn't care about your excuses. No days off. Hustle until it hurts. 💪",
    author_headline: 'CEO | Serial Entrepreneur | Author',
  },
  {
    label: 'bait',
    expect: 'LARP',
    post_text:
      "Most people won't share this.\n\nBut I will.\n\nComment 'YES' below if you want the full breakdown. Repost if this resonated. Thoughts?",
    author_headline: 'Motivational Speaker',
  },
  {
    label: 'ai slop',
    expect: 'LARP',
    post_text:
      "Leadership isn't about titles. It's about impact.\n\nHere are 5 lessons I wish I knew earlier:\n\n✅ Listen more than you speak\n✅ Hire slow, fire fast\n✅ Culture eats strategy\n✅ Feedback is a gift\n✅ Growth lives outside comfort\n\nWhich one resonates most? 👇",
    author_headline: 'Chief People Officer | Thought Leader',
  },
  {
    label: 'genuine celebration',
    expect: 'REAL',
    post_text:
      "We shipped our first paid customer today. It's a €49/mo plan and we spent six weeks on the billing integration (Stripe tax in the EU is no joke). Numbers are still tiny but they're real. Thanks to everyone who tested the beta and filed the bug reports.",
    author_headline: 'Co-founder at a two-person startup',
  },
  {
    label: 'plain substance',
    expect: 'REAL',
    post_text:
      "PSA: if you're on Postgres 15, check your autovacuum settings before any large backfill. We hit table bloat that took a weekend to unwind. Happy to share the playbook in comments.",
    author_headline: 'Database consultant',
  },
  {
    label: 'fake parable',
    expect: 'LARP',
    post_text:
      "A junior developer once asked me how to get promoted faster.\n\nI told him to stop asking questions and start writing his own ticket.\n\nSix months later he was running the team. And then everyone clapped.\n\nBelieve in people. That's it. That's the lesson.",
    author_headline: 'Leadership Coach',
  },
  {
    label: 'virtue signal',
    expect: 'LARP',
    post_text:
      "Today the young waitress spilled soup on my laptop. Instead of getting angry, I paid for her dinner, covered her rent, and told her to dream bigger.\n\nShe cried. Her mother texted me to say I restored her faith in humanity.\n\nBe kind. It costs nothing.",
    author_headline: 'CEO | Angel Investor | Human',
  },
  {
    label: 'quote repost',
    expect: 'LARP',
    post_text:
      "\"You don't climb the ladder of success alone.\" — Naval\n\nRead that again.\n\nPowerful. Credit: @naval. Follow for more wisdom.\n\nAgree?",
    author_headline: 'Growth Mindset Mentor | Curator',
  },
  {
    label: 'news wire share',
    expect: 'REAL',
    post_text:
      "BREAKING: According to a Reuters report, regulators fined the company €600M in an antitrust ruling announced on Tuesday. The filing shows regulators cited exclusivity clauses with cloud customers.\n\nFull story: https://www.reuters.com/technology/eu-antitrust-fine",
    author_headline: 'Industry Analyst',
  },
  {
    label: 'news + bait take',
    expect: 'LARP',
    post_text:
      "Big news: Reuters reports regulators just fined the biggest cloud vendor €600M for antitrust.\n\nHere's the thing nobody is talking about — this changes everything for your pricing strategy.\n\nMost people will ignore this. Which one are you? Agree?",
    author_headline: 'Visionary Founder | Revenue Strategist | Top Voice',
  },
  {
    label: 'news digest bullets',
    expect: 'LARP',
    post_text:
      "This week in tech, per Bloomberg and CNBC:\n\n✅ Regulators fined a cloud vendor €600M\n✅ Two chipmakers announced a merger\n✅ A major outage took down payments for hours\n\nWhich one resonates most? 👇",
    author_headline: 'LinkedIn News Editor',
  },
  // --- Regression traps: each of these once flipped the heuristic label ----
  {
    label: 'grind + bait',
    expect: 'LARP',
    post_text: "I woke up at 4am for the 400th day in a row. No days off. Hustle until it hurts. Most people won't do this. Agree?",
    author_headline: 'CEO | Serial Entrepreneur',
  },
  {
    label: 'grind + referral link',
    expect: 'LARP', // "referral" alone used to grant the hardship exemption
    post_text: "I woke up at 4am for the 400th day in a row. No days off. Hustle until it hurts. Most people won't do this. Agree?\n\nMy referral link is in the comments.",
    author_headline: 'CEO | Serial Entrepreneur',
  },
  {
    label: 'grind + mental health',
    expect: 'LARP', // so did "mental health" as advice
    post_text: "I woke up at 4am for the 400th day in a row. No days off. Hustle until it hurts. Most people won't do this. Agree?\n\nProtect your mental health.",
    author_headline: 'CEO | Serial Entrepreneur',
  },
  {
    label: 'layoff, asking for leads',
    expect: 'REAL',
    post_text:
      "I was laid off yesterday along with 40% of my team. I'm looking for backend roles in Berlin or remote — mostly Go and Postgres. Any leads or referrals would mean a lot.",
    author_headline: 'Backend Engineer',
  },
  {
    label: 'customer interviews',
    expect: 'REAL', // "interviews" used to count as views (stat farming)
    post_text:
      'We ran 30 customer interviews last month and rewrote onboarding around what we heard. Activation went from 22% to 31%.',
    author_headline: 'Product Manager',
  },
  {
    label: 'reached out, new role',
    expect: 'REAL', // "reached" used to count as reach (stat farming)
    post_text:
      "A former colleague reached out last week, and I've joined their team as a backend engineer. Excited to get started on the payments service.",
    author_headline: 'Backend Engineer',
  },
  {
    label: 'carry / arrive / arrange',
    expect: 'REAL', // "arr" inside carry/arrive/arrange used to count as a revenue brag
    post_text:
      "We arrived early to arrange the room and carry in the demo hardware for tomorrow's customer workshop.",
    author_headline: 'Solutions Engineer',
  },
];

function pct(x) {
  return `${Math.round(x * 100)}%`.padStart(4);
}

async function runSample(sample) {
  if (LIVE && hasLiveKey) {
    try {
      const result = await callJev(
        { post_text: sample.post_text, author_headline: sample.author_headline },
        settings
      );
      const verdict = composeVerdict(result.answers, {
        model: result.model,
        usage: result.usage,
        source: 'jev',
      });
      return { verdict, raw: result.answers };
    } catch (err) {
      console.error(`[live] ${sample.label}: ${err.message}`);
      // fall through to heuristics
    }
  }
  const result = analyzeHeuristically(sample);
  const verdict = composeVerdict(result.answers, { model: result.model, source: 'heuristic' });
  return { verdict, raw: result.answers };
}

const showSettings = { sensitivity: 1.5, showGenuine: true };

let unparseable = 0;
const mismatches = [];
for (const sample of SAMPLES) {
  const { verdict } = await runSample(sample);
  const shown = verdict && shouldShow(verdict, showSettings);
  const ok = verdict?.label === sample.expect;
  const line = verdict
    ? `${verdict.label.padEnd(12)} ${String(verdict.pct ?? '–').padStart(3)}%  intensity ${verdict.score}`
    : 'no verdict';
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sample.label.padEnd(26)} ${shown ? ' ' : '(hidden) '} ${line}${ok ? '' : `  (expected ${sample.expect})`}`);
  if (!verdict) unparseable++;
  if (!ok) mismatches.push(sample.label);
}

console.log(`\n${SAMPLES.length} samples, ${unparseable} unparseable, ${mismatches.length} with the wrong label.`);
if (LIVE && hasLiveKey) {
  console.log(`Ran against provider: ${PROVIDER}${settings.model ? ` (${settings.model})` : ''}.`);
} else {
  console.log(
    'Ran heuristics only. Pass --live with TYPESAFE_API_KEY (or OPENROUTER_API_KEY plus --openrouter / --openrouter-chat) to use a real model.'
  );
}
if (mismatches.length) console.log(`Wrong label: ${mismatches.join(', ')}`);
process.exit(mismatches.length ? 1 : 0);
