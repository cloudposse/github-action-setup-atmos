import fs from "fs";
import os from "os";
import path from "path";

import { getVersionFromFile, parseToolVersions } from "../main";

describe("parseToolVersions", () => {
  it("returns the atmos version from a .tool-versions file", () => {
    expect(parseToolVersions("terraform 1.7.0\natmos 1.15.0\n")).toBe("1.15.0");
  });

  it("selects the first version of the qualified Atmos tool", () => {
    const content = "hashicorp/terraform 1.9.8\nother/atmos 9.0.0\ncloudposse/atmos v1.235.0 1.234.0\nhelm/helm 3.0.0";
    expect(parseToolVersions(content)).toBe("v1.235.0");
  });

  it("ignores comments and blank lines", () => {
    expect(parseToolVersions("# pinned tools\n\n  atmos   1.13.0  \n")).toBe("1.13.0");
  });

  it("returns an empty string when atmos is not declared", () => {
    expect(parseToolVersions("terraform 1.7.0\nhelm 3.14.0\n")).toBe("");
  });

  it("does not match a tool whose name only contains 'atmos'", () => {
    expect(parseToolVersions("atmos-pro 2.0.0\n")).toBe("");
  });
});

describe("getVersionFromFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "atmos-version-file-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { force: true, recursive: true });
  });

  const write = (name: string, content: string): string => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content);

    return filePath;
  };

  it("reads the atmos version from a .tool-versions file", () => {
    const filePath = write(".tool-versions", "atmos 1.15.0\n");
    expect(getVersionFromFile(filePath)).toBe("1.15.0");
  });

  it("reads the Atmos entry from a renamed tool manifest", () => {
    const file = write(".tool-versions.ci", "terraform 1.7.0\ncloudposse/atmos v1.222.0 1.221.0");
    expect(getVersionFromFile(file)).toBe("v1.222.0");
  });

  it("rejects a renamed manifest containing only other tools", () => {
    expect(() => getVersionFromFile(write("ci.versions", "terraform 1.7.0"))).toThrow("No atmos version found");
  });

  it.each(["latest", ">=1.2.0 <2"])("preserves the plain version selector %s", (spec) => {
    expect(getVersionFromFile(write("ci.version", spec))).toBe(spec);
  });

  it("reads a plain version file as the version", () => {
    const filePath = write(".atmos-version", "1.14.0\n");
    expect(getVersionFromFile(filePath)).toBe("1.14.0");
  });

  it("falls back when the discovered file is missing or contains only other tools", () => {
    expect(getVersionFromFile(path.join(dir, ".tool-versions"), false)).toBe("");
    expect(getVersionFromFile(write(".tool-versions", "terraform 1.7.0"), false)).toBe("");
  });

  it("throws when the file does not exist", () => {
    expect(() => getVersionFromFile(path.join(dir, "missing"))).toThrow("does not exist");
  });

  it.each(["# only comments\n", "terraform 1.7.0\n", "atmos # unpinned\n"])(
    "throws when no Atmos version is declared in %j",
    (content) => {
      const filePath = write(".tool-versions", content);
      expect(() => getVersionFromFile(filePath)).toThrow("No atmos version found");
    }
  );
});
