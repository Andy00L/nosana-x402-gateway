const fakeUpstreamsUrl = process.env.FAKE_UPSTREAMS_URL;
if (!fakeUpstreamsUrl) {
  console.error("[redirectFetch] FAKE_UPSTREAMS_URL is required");
  process.exit(1);
}
const realFetch = globalThis.fetch;
const redirectToFake = (input: string | URL | Request, init?: RequestInit) => {
  const originalRequest = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
  const originalUrl = new URL(originalRequest.url);
  if (originalUrl.hostname === "127.0.0.1" || originalUrl.hostname === "localhost") {
    return realFetch(originalRequest);
  }
  const fakeUrl = `${fakeUpstreamsUrl}/${originalUrl.hostname}${originalUrl.pathname}${originalUrl.search}`;
  return realFetch(new Request(fakeUrl, originalRequest));
};
globalThis.fetch = Object.assign(redirectToFake, { preconnect: realFetch.preconnect });
