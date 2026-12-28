# Testing article exports

From the repository root with Playwright, its browsers, unzip and jsdom installed, run

```sh
node --test tests/hn-epub.cjs
node --test tests/article-epub.cjs
PW_BROWSER=webkit node --test tests/article-epub.cjs
PW_BROWSER=firefox node --test tests/article-epub.cjs
```

The browser suite runs offline with synthetic responses. It tests both direct and server-assisted fetching, local paste, cancellation, failed requests, mobile alerts, metadata, safe links and EPUB content. To use a separate Chromium binary, set CHROMIUM_PATH.

## Live smoke test

1. Open the tool on the HTTPS site and choose **an essay**. This loads Joan Didion’s [On Self-Respect](https://www.vogue.com/article/joan-didion-self-respect-essay-1961). If the publisher blocks a direct browser fetch, the checked fallback should request public HTML from Jina Reader.
2. Check the title and byline. Compare the preview and the paragraphs in the downloaded start.xhtml with the article body on Vogue. At release the article had 14 paragraphs including the editorial introduction, with 1,927 words. Popular stories, newsletters and related videos should be absent.
3. Change the cover, download again and confirm that the body did not change. Run EPUBCheck on the downloads.
4. Disable Jina Reader and try a site that blocks direct reading. The error should offer **Paste article text**. Build from text and confirm that no network request carries the text. Use **Clear** to remove both drafts.
5. Verify the discussion and collection examples still use their dedicated importers.
