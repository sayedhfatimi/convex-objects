import { describe, expect, test } from "vitest";
import completeMultipart from "../../test/fixtures/s3/complete-multipart-upload.xml?raw";
import copyObject from "../../test/fixtures/s3/copy-object-result.xml?raw";
import copyPart from "../../test/fixtures/s3/copy-part-result.xml?raw";
import cors from "../../test/fixtures/s3/cors-configuration.xml?raw";
import deleteResult from "../../test/fixtures/s3/delete-result.xml?raw";
import errorXml from "../../test/fixtures/s3/error.xml?raw";
import initiate from "../../test/fixtures/s3/initiate-multipart-upload.xml?raw";
import list from "../../test/fixtures/s3/list-objects-v2.xml?raw";
import { xmlBlocks, xmlText } from "./xml.js";

// `encoding-type=url`: S3 percent-encodes keys, with a space as "+".
const decodeKey = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));

describe("ListBucketResult", () => {
  test("keys decode from encoding-type=url", () => {
    const keys = xmlBlocks(list, "Contents").map((c) =>
      decodeKey(xmlText(c, "Key") ?? ""),
    );
    expect(keys).toEqual([
      "venue=binance/day=2026-12-01/part=00.parquet",
      "venue=binance/my report final.json",
      "venue=binance/café ✓.txt",
    ]);
  });
  test("paging fields, sizes and etags", () => {
    expect(xmlText(list, "IsTruncated")).toBe("true");
    expect(xmlText(list, "NextContinuationToken")).toBe(
      "1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=",
    );
    const [first] = xmlBlocks(list, "Contents");
    expect(xmlText(first ?? "", "Size")).toBe("1048576");
    expect(xmlText(first ?? "", "ETag")).toBe(
      '"9b2cf535f27731c974343645a3985328"',
    );
    const [common] = xmlBlocks(list, "CommonPrefixes");
    expect(decodeKey(xmlText(common ?? "", "Prefix") ?? "")).toBe(
      "venue=binance/day=2026-12-05/",
    );
  });
});

describe("other replies", () => {
  test("InitiateMultipartUploadResult", () => {
    expect(xmlText(initiate, "UploadId")).toBe(
      "VXBsb2FkIElEIGZvciA2aWWpbmcncyBteS1tb3ZpZS5tMnRzIHVwbG9hZA",
    );
  });
  test("CompleteMultipartUploadResult", () => {
    expect(xmlText(completeMultipart, "ETag")).toBe(
      '"3858f62230ac3c915f300c664312c11f-9"',
    );
    expect(xmlText(completeMultipart, "Key")).toBe("u/podcast-episode-12.mp3");
  });
  test("CopyObjectResult and CopyPartResult", () => {
    expect(xmlText(copyObject, "ETag")).toBe(
      '"6805f2cfc46c0f04559748bb039d69ae"',
    );
    expect(xmlText(copyPart, "ETag")).toBe(
      '"b0c2f1a9e8d34c7a8f2e1d6b5a4c3d2e"',
    );
  });
  test("DeleteResult has one deleted key and one error with its Code", () => {
    const deleted = xmlBlocks(deleteResult, "Deleted").map((d) =>
      xmlText(d, "Key"),
    );
    expect(deleted).toEqual(["u/a b+c/old.json"]);
    const errors = xmlBlocks(deleteResult, "Error");
    expect(errors).toHaveLength(1);
    expect(xmlText(errors[0] ?? "", "Code")).toBe("AccessDenied");
    expect(xmlText(errors[0] ?? "", "Key")).toBe("u/locked/keep.json");
  });
  test("CORSConfiguration lists repeated tags", () => {
    expect(xmlBlocks(cors, "CORSRule")).toHaveLength(1);
    expect(xmlBlocks(cors, "AllowedMethod").map((m) => m)).toEqual([
      "PUT",
      "GET",
    ]);
    expect(xmlText(cors, "MaxAgeSeconds")).toBe("3000");
  });
  test("Error decodes entities in the message", () => {
    expect(xmlText(errorXml, "Code")).toBe("SignatureDoesNotMatch");
    expect(xmlText(errorXml, "Message")).toContain("key & signing method");
  });
});

describe("xmlText", () => {
  test("decodes named and numeric entities", () => {
    expect(xmlText("<a>x &amp; &#x41;</a>", "a")).toBe("x & A");
    expect(
      xmlText("<a>&lt;b&gt; &quot;q&quot; &apos;s&apos; &#66;</a>", "a"),
    ).toBe("<b> \"q\" 's' B");
  });
  test("is absent for a missing tag", () => {
    expect(xmlText("<a>1</a>", "b")).toBeUndefined();
  });
  test("a tag name is not matched as a prefix of another", () => {
    expect(xmlText("<KeyCount>3</KeyCount><Key>k</Key>", "Key")).toBe("k");
  });
  test("handles empty and CDATA content", () => {
    expect(xmlText("<a></a>", "a")).toBe("");
    expect(xmlText("<a><![CDATA[<x> & y]]></a>", "a")).toBe("<x> & y");
  });
});
