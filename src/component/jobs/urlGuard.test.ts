import { afterEach, describe, expect, test, vi } from "vitest";
import {
  checkUrl,
  guardedFetch,
  hopSecrets,
  MAX_REDIRECTS,
} from "./urlGuard.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const refusal = (url: string): Error | undefined => {
  try {
    checkUrl(url, {});
  } catch (e) {
    return e as Error;
  }
  return undefined;
};

const refused = (url: string, rule: string) => {
  const error = refusal(url);
  expect(error, url).toMatchObject({ data: { code: "URL_REFUSED" } });
  const message = (error as Error).message;
  expect(message, url).toContain(rule);
  // Never the path or query (they may carry a signature).
  expect(message).not.toContain("sig=");
  expect(message).not.toContain("/secret");
};

describe("checkUrl", () => {
  test("https to a public host passes", () => {
    expect(checkUrl("https://backup.example/a?sig=x", {}).host).toBe(
      "backup.example",
    );
    expect(checkUrl("https://8.8.8.8/a", {}).host).toBe("8.8.8.8");
    expect(checkUrl("https://[2606:4700::1111]/a", {}).host).toBe(
      "[2606:4700::1111]",
    );
  });

  test.each([
    ["http://backup.example/secret?sig=x", "https only"],
    ["ftp://backup.example/a", "https only"],
    ["not a url?sig=x", "not a URL"],
    ["https://localhost/secret?sig=x", "localhost"],
    ["https://api.localhost./a", "localhost"],
    // IPv4
    ["https://0.0.0.0/a", "unspecified"],
    ["https://0.1.2.3/a", "unspecified"],
    ["https://10.1.2.3/secret?sig=x", "private"],
    ["https://100.64.0.1/a", "shared address"],
    ["https://100.127.255.255/a", "shared address"],
    ["https://127.0.0.1/a?sig=x", "loopback"],
    ["https://127.8.9.10/a", "loopback"],
    ["https://2130706433/a", "loopback"],
    ["https://169.254.169.254/latest/meta-data", "link-local"],
    ["https://172.16.0.1/a", "private"],
    ["https://172.31.255.255/a", "private"],
    ["https://192.0.0.8/a", "special-purpose"],
    ["https://192.0.2.1/a", "documentation"],
    ["https://192.168.1.1/a", "private"],
    ["https://198.18.0.1/a", "benchmarking"],
    ["https://198.19.255.255/a", "benchmarking"],
    ["https://198.51.100.7/a", "documentation"],
    ["https://203.0.113.9/a", "documentation"],
    ["https://224.0.0.1/a", "multicast"],
    ["https://239.255.255.250/a", "multicast"],
    ["https://240.0.0.1/a", "reserved"],
    ["https://255.255.255.255/a", "broadcast"],
    // IPv6
    ["https://[::]/a", "unspecified"],
    ["https://[::1]/a", "loopback"],
    ["https://[fe80::1]/a", "link-local"],
    ["https://[fc00::1]/a", "unique local"],
    ["https://[fd12:3456::1]/a", "unique local"],
    ["https://[ff02::1]/a", "multicast"],
    ["https://[2001:db8::1]/a", "documentation"],
    // IPv4 inside IPv6, unwrapped and checked as IPv4
    ["https://[::ffff:127.0.0.1]/a", "loopback"],
    ["https://[::ffff:10.0.0.1]/a", "private"],
    ["https://[::ffff:a9fe:a9fe]/a", "link-local"],
    ["https://[64:ff9b::10.0.0.1]/a", "private"],
    ["https://[64:ff9b:1::a9fe:a9fe]/a", "local-use NAT64"],
    ["https://[64:ff9b:1::808:808]/a", "local-use NAT64"],
    ["https://[64:ff9b:1:ffff::1]/a", "local-use NAT64"],
    ["https://[2002:c0a8:0101::1]/a", "private"],
    ["https://[2002:7f00:0001::]/a", "loopback"],
    // Teredo: the client address is the last 32 bits inverted.
    ["https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/a", "documentation"],
    ["https://[2001:0:1:2:3:4:f5ff:fefe]/a", "private"],
  ])("%s is refused (%s)", (url, rule) => {
    refused(url, rule);
  });

  test.each([
    "https://172.15.0.1/a",
    "https://172.32.0.1/a",
    "https://192.169.0.1/a",
    "https://11.0.0.1/a",
    "https://100.63.255.255/a",
    "https://100.128.0.1/a",
    "https://198.17.0.1/a",
    "https://198.20.0.1/a",
    "https://192.0.1.1/a",
    "https://203.0.114.1/a",
    "https://223.255.255.255/a",
    "https://1.1.1.1/a",
    "https://[fec0::1]/a",
    "https://[2001:db9::1]/a",
    "https://[2606:4700::1111]/a",
    "https://[64:ff9b::8.8.8.8]/a",
    "https://[2002:0808:0808::1]/a",
    "https://[2001:0:4136:e378:8000:63bf:f7f7:f7f7]/a",
  ])("%s is allowed", (url) => {
    expect(refusal(url)).toBeUndefined();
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
  const redirect = (to: string, status = 302) =>
    new Response(null, { status, headers: { location: to } });
  const GET = { method: "GET", follow: true } as const;

  test("follows GET redirects by hand, re-checking each hop", async () => {
    const fetchFn = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("https://cdn.example/b"))
      .mockResolvedValueOnce(new Response("ok"));
    const { response, secrets } = await guardedFetch(
      "https://a.example/a",
      () => ({ method: "GET" }),
      {},
      GET,
    );
    expect(await response.text()).toBe("ok");
    // Every hop's URL, for the caller to scrub a later error against.
    expect(secrets).toContain("https://cdn.example/b");
    expect(fetchFn.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://a.example/a",
      "https://cdn.example/b",
    ]);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  test("the previous response's body is cancelled on every redirect", async () => {
    const cancelled: number[] = [];
    const hop = (n: number) =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled.push(n);
          },
        }),
        { status: 302, headers: { location: `https://a.example/${n + 1}` } },
      );
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(hop(0))
      .mockResolvedValueOnce(hop(1))
      .mockResolvedValueOnce(new Response("ok"));
    await guardedFetch("https://a.example/0", () => ({}), {}, GET);
    expect(cancelled).toEqual([0, 1]);
  });

  test("a redirect to a private address is refused", async () => {
    const fetchFn = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("https://192.168.1.1/x?sig=s"));
    await expect(
      guardedFetch("https://a.example/a", () => ({ method: "GET" }), {}, GET),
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
      await (
        await guardedFetch("https://a.example/0", () => ({}), {}, GET)
      ).response.text(),
    ).toBe("ok");
    vi.restoreAllMocks();
    hops(MAX_REDIRECTS + 1);
    await expect(
      guardedFetch(
        "https://a.example/0",
        () => ({}),
        { allowPrivateNetwork: true },
        GET,
      ),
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
      guardedFetch(
        "http://10.0.0.5/a",
        () => ({}),
        { allowPrivateNetwork: true },
        GET,
      ),
    ).rejects.toMatchObject({ data: { code: "URL_REFUSED" } });
  });

  test("an upload never follows a redirect", async () => {
    const fetchFn = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect("https://b.example/x", 307));
    await expect(
      guardedFetch(
        "https://a.example/x",
        () => ({ method: "PUT", body: "x" }),
        {},
        { method: "PUT", follow: false },
      ),
    ).rejects.toThrow(
      "the destination redirected; upload links must not redirect",
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test("a failing hop's error names only its scheme and host", async () => {
    const hop = "https://cdn.example/secret/path?token=tok123&x=1";
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(redirect(hop))
      .mockRejectedValueOnce(new TypeError(`fetch failed: ${hop}`));
    const error = await guardedFetch(
      "https://a.example/a?sig=first",
      () => ({}),
      {},
      GET,
    ).catch((e: Error) => e);
    expect(error).toMatchObject({ data: { code: "PROVIDER" } });
    const message = (error as Error).message;
    expect(message).toContain("https://cdn.example");
    for (const leak of ["tok123", "/secret/path", "first", "x=1"]) {
      expect(message).not.toContain(leak);
    }
  });

  test("short query values that aren't credentials are left in error text", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new TypeError("could not resolve host for a request that took 3600 ms"),
    );
    const error = await guardedFetch(
      "https://a.example/o?X-Amz-SignedHeaders=host&X-Amz-Expires=3600&X-Amz-Signature=abc&X-Amz-Credential=AKIA%2Fx",
      () => ({}),
      {},
      GET,
    ).catch((e: Error) => e);
    const message = (error as Error).message;
    expect(message).toContain("could not resolve host");
    expect(message).toContain("3600 ms");
  });

  test("credential, signature and token values are scrubbed however short", () => {
    const secrets = hopSecrets(
      "https://a.example/o?X-Amz-Signature=abc&X-Amz-Security-Token=tk&X-Amz-Credential=AK&token=t1&X-Amz-Expires=3600&long=abcdefgh",
    );
    for (const kept of ["abc", "tk", "AK", "t1", "abcdefgh"]) {
      expect(secrets).toContain(kept);
    }
    expect(secrets).not.toContain("3600");
  });
});
