export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export const defaultFetcher: Fetcher = (url, init) => fetch(url, init);

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Browser-shaped headers shared by session-authenticated transports. */
export const BROWSER_HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
  'content-type': 'application/json',
  origin: 'https://app.apollo.io',
  referer: 'https://app.apollo.io/',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
  'x-accept-language': 'en',
  'x-referer-host': 'app.apollo.io',
  'x-referer-path': '/people',
};
