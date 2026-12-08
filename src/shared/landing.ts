/**
 * The words of the start page. The web app shows them (src/web/pages/Landing.tsx), and the server
 * writes the same words into the page it sends (src/server/web.ts), so a visitor or a search engine
 * that runs no JavaScript still gets the text.
 */
export const LANDING = {
  headline: 'GitHub forgets your traffic after 14 days.',
  headlineSecond: 'RepoEasy keeps it.',
  lede: 'Sign in once and RepoEasy archives views, visitors, clones, referrers and stars for your repositories every day. Months later you can still answer "did that launch actually work?"',
  featuresTitle: 'What you get',
  features: [
    {
      title: 'Traffic past 14 days',
      body: 'GitHub only keeps views and clones for two weeks. RepoEasy saves them every day, so you can look back months or years and see what a launch or a blog post really did.',
    },
    {
      title: 'Follow any public repository',
      body: "Track stars, forks, issues and releases for projects you don't own, on GitHub or Codeberg: a dependency, a competitor, or an idea you want to watch grow.",
    },
    {
      title: 'One view across all your repositories',
      body: 'Lifetime totals, top repositories, referrers, languages and a commit calendar, all in a single overview.',
    },
    {
      title: 'Stars and releases, with history',
      body: 'Daily snapshots, star history backfilled from before you signed up, and release download counts over time.',
    },
    {
      title: 'Private repositories included',
      body: 'Repositories you can push to are supported, private or public. Public share pages and badges are always opt-in, one repository at a time.',
    },
    {
      title: 'Self-host it or use the hosted version',
      body: 'Run it on your own machine with everything unlocked, or let us run it for you.',
    },
  ],
  notAffiliated: 'Not affiliated with GitHub.',
} as const;

export const SOURCE_URL = 'https://github.com/Siekwie/RepoEasy';
