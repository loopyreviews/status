// A Cloudflare Worker that starts the status workflow on a five-minute cron trigger, because GitHub's own
// schedule runs late, skips runs, or on a new repository may not fire at all. It holds one secret,
// GITHUB_TOKEN: a fine-grained token for loopyreviews/status alone, with Actions read and write.
const DISPATCH_URL =
  'https://api.github.com/repos/loopyreviews/status/actions/workflows/status.yml/dispatches';

export default {
  async scheduled(_controller, env) {
    const response = await fetch(DISPATCH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'loopy-status-cron',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ ref: 'main' }),
    });

    // Throwing marks the invocation failed in the Worker's logs, which is where a bad token shows up.
    if (response.status !== 204) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`GitHub answered ${response.status}: ${detail}`);
    }
  },

  // The Worker has no page of its own.
  async fetch() {
    return new Response('Not found', { status: 404 });
  },
};
