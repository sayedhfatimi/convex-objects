import { afterEach, describe, expect, test, vi } from "vitest";
import { checkUrl, guardedFetch, MAX_REDIRECTS } from "./urlGuard.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const refused = (url: string, rule: string) => {
  let error: unknown;
  try {
    checkUrl(url, {});
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({ data: { code: "URL_REFUSED" } });
  const message = (error as Error).message;
  expect(message).toContain(rule);
  // Never the query string (it may carry a signature).
  expect(message).not.toContain("sig=");
};

describe("checkUrl", () => {
  test("https to a public host passes", () => {
    expect(checkUrl("https://backup.example/a?sig=x", {}).host).toBe(
      "backup.example",
    );
    expect(checkUrl("https://8.8.8.8/a", {}).host).toBe("8.8.8.8");
    expect(checkUrl("https://[2001:db8::1]/a", {}).host).toBe("[2001:db8::1]");
  });

  test("each refusal names its rule", () => {
    refused("http://backup.example/a?sig=x", "https only");
    refused("ftp://backup.example/a", "https only");
    refused("not a url?sig=x", "not a URL");
    refused("https://localhost/a?sig=x", "localhost");
    refused("https://api.localhost./a", "localhost");
    refused("https://127.0.0.1/a?sig=x", "loopback");
    refused("https://127.8.9.10/a", "loopback");
    refused("https://2130706433/a", "loopback");
    refused("https://[::1]/a", "loopback");
    refused("https://10.1.2.3/a?sig=x", "private");
    refused("https://172.16.0.1/a", "private");
    refused("https://172.31.255.255/a", "private");
    refused("https://192.168.1.1/a", "private");
    refused("https://169.254.169.254/latest/meta-data", "link-local");
    refused("https://[fe80::1]/a", "link-local");
    refused("https://[fc00::1]/a", "unique local");
    refused("https://[fd12:3456::1]/a", "unique local");
    refused("https://0.0.0.0/a", "unspecified");
    refused("https://[::]/a", "unspecified");
    refused("https://[::ffff:127.0.0.1]/a", "loopback");
    refused("https://[::ffff:10.0.0.1]/a", "private");
    refused("https://[::ffff:a9fe:a9fe]/a", "link-local");
  });

  test("addresses next to the private ranges pass", () => {
    for (const url of [
      "https://172.15.0.1/a",
      "https://172.32.0.1/a",
      "https://192.169.0.1/a",
      "https://11.0.0.1/a",
      "https://[fec0::1]/a",
    ]) {
      expect(() => checkUrl(url, {})).not.toThrow();
    }
  });

  test("allowPrivateNetwork lifts the https and address rules, not the scheme", () => {
    const open = { allowPrivateNetwork: true };
    expect(checkUrl("http://10.0.0.5:3210/a", open).host).toBe("10.0.0.5:3210");
    expect(checkUrl("http://localhost/a", open).host).toBe("localhost");
    expect(checkUrl("https://[::1]/a", open).host).toBe("[::1]");
    expect(() => checkUrl("ftp://10.0.0.5/a", open)).toThrow(/http or https/);
  });
});

describe("guardedFetch", () => {
  const redirect = (to: string) =>
    new Response(null, { status: 302, headers: { location: to } });

  test("follows redirects by hand, re-checking each hop", async () => {
    const fetchFn = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("https://cdn.example/b"))
      .mockResolvedValueOnce(new Response("ok"));
    const res = await guardedFetch(
      "https://a.example/a",
      () => ({ method: "GET" }),
      {},
    );
    expect(await res.text()).toBe("ok");
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://a.example/a",
      "https://cdn.example/b",
    ]);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  test("a redirect to a private address is refused", async () => {
    const fetchFn = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("https://192.168.1.1/x?sig=s"));
    await expect(
      guardedFetch("https://a.example/a", () => ({ method: "GET" }), {}),
    ).rejects.toMatchObject({
      data: { code: "URL_REFUSED", message: expect.stringMatching(/private/) },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("at most 5 redirects, even with the opt-out", async () => {
    const hops = (n: number) => {
      const fetchFn = vi.spyOn(globalThis, "fetch");
      for (let i = 0; i < n; i++) {
        fetchFn.mockResolvedValueOnce(redirect(`https://a.example/${i + 1}`));
      }
      fetchFn.mockResolvedValueOnce(new Response("ok"));
      return fetchFn;
    };
    hops(MAX_REDIRECTS);
    expect(
      await (await guardedFetch("https://a.example/0", () => ({}), {})).text(),
    ).toBe("ok");
    vi.restoreAllMocks();
    hops(MAX_REDIRECTS + 1);
    await expect(
      guardedFetch("https://a.example/0", () => ({}), {
        allowPrivateNetwork: true,
      }),
    ).rejects.toMatchObject({
      data: {
        code: "URL_REFUSED",
        message: expect.stringMatching(/too many redirects/),
      },
    });
  });

  test("the opt-out still re-checks each hop's scheme", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      redirect("file:///etc/passwd"),
    );
    await expect(
      guardedFetch("http://10.0.0.5/a", () => ({}), {
        allowPrivateNetwork: true,
      }),
    ).rejects.toMatchObject({ data: { code: "URL_REFUSED" } });
  });

  test("each hop gets a fresh request (a streamed body is opened again)", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://b.example/x" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const opened: string[] = [];
    await guardedFetch(
      "https://a.example/x",
      (url) => {
        opened.push(url.href);
        return { method: "PUT", body: "x" };
      },
      {},
    );
    expect(opened).toEqual(["https://a.example/x", "https://b.example/x"]);
  });
});
