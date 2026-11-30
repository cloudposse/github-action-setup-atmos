import childProcess from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import * as core from "@actions/core";
import * as io from "@actions/io";
import * as tc from "@actions/tool-cache";
import { RequestError } from "octokit";

import { githubReleaseArm } from "../__fixtures__/github-releases";
import * as installer from "../installer";
import { IAtmosVersion, IAtmosVersionInfo } from "../interfaces";
import { run } from "../main";
import * as sys from "../system";

const mockPaginateIterator = jest.fn();
const mockGetReleaseByTag = jest.fn();
const mockGetLatestRelease = jest.fn();

jest.mock("@actions/core");
jest.mock("@actions/io");
jest.mock("@actions/tool-cache");
jest.mock("octokit", () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    paginate: {
      iterator: mockPaginateIterator
    },
    rest: {
      repos: {
        listReleases: jest.fn(),
        getReleaseByTag: mockGetReleaseByTag,
        getLatestRelease: mockGetLatestRelease
      }
    }
  })),
  RequestError: class RequestError extends Error {}
}));

const repoParent = path.resolve(__dirname, "..", "..", "..");
const atmosInstallPath = path.join(repoParent, "atmos");

const mockReadFileSync = (implementation: (filePath: fs.PathOrFileDescriptor) => string | Buffer) => {
  jest.spyOn(fs, "readFileSync").mockImplementation(implementation as unknown as typeof fs.readFileSync);
};

const versionInfo: IAtmosVersionInfo = {
  downloadUrl: "https://example.test/atmos",
  resolvedVersion: "v1.222.0",
  fileName: "atmos_1.222.0_linux_amd64"
};

const versionInfoWithChecksum: IAtmosVersionInfo = {
  ...versionInfo,
  checksumsUrl: "https://example.test/atmos_1.222.0_SHA256SUMS"
};

const releaseCandidates: IAtmosVersion[] = [
  {
    name: "v1.222.0",
    prerelease: false,
    assets: [
      {
        name: "atmos_1.222.0_linux_amd64",
        os: "linux",
        arch: "amd64",
        browser_download_url: "https://example.test/linux"
      },
      {
        name: "atmos_1.222.0_darwin_amd64",
        os: "darwin",
        arch: "amd64",
        browser_download_url: "https://example.test/darwin"
      },
      {
        name: "atmos_1.222.0_windows_amd64.exe",
        os: "windows",
        arch: "amd64",
        browser_download_url: "https://example.test/windows"
      }
    ]
  }
];

const githubRelease = {
  tag_name: "v1.222.0",
  prerelease: false,
  assets: [
    ...releaseCandidates[0].assets.map((asset) => ({
      name: asset.name,
      browser_download_url: asset.browser_download_url
    })),
    {
      name: "atmos_1.222.0_SHA256SUMS",
      browser_download_url: "https://example.test/checksums"
    }
  ]
};

const mockPlatform = (platform: NodeJS.Platform) => {
  jest.spyOn(os, "platform").mockReturnValue(platform);
};

const setupInstallSpies = (platform: NodeJS.Platform, downloadPath = "downloaded-atmos") => {
  mockPlatform(platform);
  jest.spyOn(fs, "chmodSync").mockReturnValue();
  jest.spyOn(fs, "readFileSync").mockReturnValue("compiled wrapper");
  jest.spyOn(fs, "writeFileSync").mockReturnValue();
  jest.spyOn(tc, "downloadTool").mockResolvedValue(downloadPath);
  jest.spyOn(io, "mkdirP").mockResolvedValue();
  jest.spyOn(io, "cp").mockResolvedValue();
  jest.spyOn(io, "rmRF").mockResolvedValue();
};

describe("Setup Atmos", () => {
  beforeEach(() => {
    mockPaginateIterator.mockImplementation(async function* paginateReleases() {
      yield { data: [githubRelease] };
    });
    mockGetReleaseByTag.mockResolvedValue({ data: githubRelease });
    mockGetLatestRelease.mockResolvedValue({ data: githubRelease });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe("release assets", () => {
    it.each`
      version            | expected
      ${"1.10beta1"}     | ${"1.10.0-beta.1"}
      ${"1.10rc1"}       | ${"1.10.0-rc.1"}
      ${"v1.222.0-rc.1"} | ${"1.222.0-rc.1"}
    `("normalizes $version to semver", ({ version, expected }) => {
      expect(installer.makeSemver(version)).toEqual(expected);
    });

    it("rejects versions that cannot be coerced to semver", () => {
      expect(() => installer.makeSemver("not-a-version")).toThrow("can't be changed to SemVer notation");
    });

    it.each`
      assetName                            | expectedOs   | expectedArch
      ${"atmos_1.222.0_linux_amd64"}       | ${"linux"}   | ${"amd64"}
      ${"atmos_1.222.0_darwin_amd64"}      | ${"darwin"}  | ${"amd64"}
      ${"atmos_1.222.0_windows_amd64.exe"} | ${"windows"} | ${"amd64"}
    `("parses $assetName", ({ assetName, expectedOs, expectedArch }) => {
      expect(installer.parseAtmosReleaseAsset(assetName, "https://example.test")).toEqual({
        name: assetName,
        os: expectedOs,
        arch: expectedArch,
        browser_download_url: "https://example.test"
      });
    });

    it("ignores non-binary assets", () => {
      expect(
        installer.parseAtmosReleaseAsset("atmos_1.222.0_SHA256SUMS", "https://example.test/checksums")
      ).toBeUndefined();
    });

    it.each`
      assetName
      ${"atmos_1.222.0_windows_amd64"}
      ${"atmos_1.222.0_linux_amd64.exe"}
      ${"terraform_1.222.0_linux_amd64"}
    `("rejects malformed asset $assetName", ({ assetName }) => {
      expect(installer.parseAtmosReleaseAsset(assetName, "https://example.test")).toBeUndefined();
    });

    it.each`
      platform    | expectedUrl
      ${"linux"}  | ${"https://example.test/linux"}
      ${"darwin"} | ${"https://example.test/darwin"}
      ${"win32"}  | ${"https://example.test/windows"}
    `("matches x64 assets on $platform", ({ platform, expectedUrl }) => {
      mockPlatform(platform as NodeJS.Platform);

      const match = installer.findVersionMatch("latest", "x64", releaseCandidates);

      expect(match?.assets).toHaveLength(1);
      expect(match?.assets[0].browser_download_url).toEqual(expectedUrl);
      expect(match?.assets[0].arch).toEqual("amd64");
    });

    it("throws when release candidates are missing", () => {
      expect(() => installer.findVersionMatch("latest", "x64", null)).toThrow("did not return results");
    });

    it("returns undefined when no matching platform asset exists", () => {
      mockPlatform("linux");

      expect(installer.findVersionMatch("latest", "arm64", releaseCandidates)).toBeUndefined();
    });

    it("returns resolved version info with checksum URL", async () => {
      mockPlatform("linux");

      await expect(installer.getMatchingVersion("latest", undefined, "x64")).resolves.toEqual({
        downloadUrl: "https://example.test/linux",
        resolvedVersion: "v1.222.0",
        fileName: "atmos_1.222.0_linux_amd64",
        checksumsUrl: "https://example.test/checksums"
      });
    });
  });

  describe("checksum verification", () => {
    it.each`
      input        | expected
      ${undefined} | ${"warn"}
      ${""}        | ${"warn"}
      ${"warn"}    | ${"warn"}
      ${"enforce"} | ${"enforce"}
      ${"skip"}    | ${"skip"}
      ${" SKIP "}  | ${"skip"}
    `("parses checksum-validation mode $input", ({ input, expected }) => {
      expect(installer.parseChecksumValidationMode(input)).toEqual(expected);
    });

    it("rejects invalid checksum-validation modes", () => {
      expect(() => installer.parseChecksumValidationMode("strict")).toThrow("Invalid checksum-validation mode");
    });

    it("parses the expected checksum for an asset", () => {
      expect(
        installer.getExpectedChecksum(
          [
            "3ce47285a8f4a23a5a9019f0f82fe41239ae23a526bb8e3edcec0d977bccd690  atmos_1.222.0_darwin_amd64",
            "5e488513434def59814045ca533797b9af6752757f6c2ade96c0a643e5baa8c3  atmos_1.222.0_linux_amd64"
          ].join("\n"),
          "atmos_1.222.0_linux_amd64"
        )
      ).toEqual("5e488513434def59814045ca533797b9af6752757f6c2ade96c0a643e5baa8c3");
    });

    it("rejects missing checksum entries", () => {
      expect(() => installer.getExpectedChecksum("", "atmos_1.222.0_linux_amd64")).toThrow("Unable to find checksum");
    });

    it("rejects invalid checksum entries", () => {
      expect(() =>
        installer.getExpectedChecksum("not-a-sha  atmos_1.222.0_linux_amd64", "atmos_1.222.0_linux_amd64")
      ).toThrow("Invalid SHA256 checksum");
    });

    it("verifies a downloaded file against SHA256SUMS", () => {
      mockReadFileSync((filePath) => {
        if (filePath === "checksums") {
          return "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5  atmos_1.222.0_linux_amd64";
        }

        return Buffer.from("payload");
      });

      installer.verifyChecksum("downloaded-atmos", "checksums", "atmos_1.222.0_linux_amd64");

      expect(core.info).toHaveBeenCalledWith("Verified SHA256 checksum for atmos_1.222.0_linux_amd64.");
    });

    it("rejects checksum mismatches", () => {
      mockReadFileSync((filePath) => {
        if (filePath === "checksums") {
          return "0000000000000000000000000000000000000000000000000000000000000000  atmos_1.222.0_linux_amd64";
        }

        return Buffer.from("payload");
      });

      expect(() => installer.verifyChecksum("downloaded-atmos", "checksums", "atmos_1.222.0_linux_amd64")).toThrow(
        "Checksum mismatch"
      );
    });
  });

  describe("install paths", () => {
    it.each`
      platform    | installWrapper | expectedBinary
      ${"linux"}  | ${false}       | ${"atmos"}
      ${"darwin"} | ${false}       | ${"atmos"}
      ${"win32"}  | ${false}       | ${"atmos.exe"}
      ${"linux"}  | ${true}        | ${"atmos-bin"}
      ${"darwin"} | ${true}        | ${"atmos-bin"}
      ${"win32"}  | ${true}        | ${"atmos-bin.exe"}
    `(
      "installs native binary on $platform with wrapper=$installWrapper",
      async ({ platform, installWrapper, expectedBinary }) => {
        setupInstallSpies(platform as NodeJS.Platform);

        await installer.installAtmosVersion(versionInfo, "token test-token", "x64", installWrapper);

        expect(io.cp).toHaveBeenCalledWith("downloaded-atmos", path.join(atmosInstallPath, expectedBinary));
        expect(io.rmRF).toHaveBeenCalledWith("downloaded-atmos");
      }
    );

    it("verifies checksums before installing", async () => {
      setupInstallSpies("linux");
      jest.spyOn(tc, "downloadTool").mockResolvedValueOnce("downloaded-atmos").mockResolvedValueOnce("checksums");
      mockReadFileSync((filePath) => {
        if (filePath === "checksums") {
          return "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5  atmos_1.222.0_linux_amd64";
        }

        return Buffer.from("payload");
      });

      await installer.installAtmosVersion(versionInfoWithChecksum, "token test-token", "x64", false);

      expect(tc.downloadTool).toHaveBeenCalledWith("https://example.test/atmos", undefined, "token test-token");
      expect(tc.downloadTool).toHaveBeenCalledWith(
        "https://example.test/atmos_1.222.0_SHA256SUMS",
        undefined,
        "token test-token"
      );
      expect(io.rmRF).toHaveBeenCalledWith("checksums");
      expect(io.cp).toHaveBeenCalledWith("downloaded-atmos", path.join(atmosInstallPath, "atmos"));
    });

    it("removes the downloaded file when checksum verification fails", async () => {
      setupInstallSpies("linux");
      jest.spyOn(tc, "downloadTool").mockResolvedValueOnce("downloaded-atmos").mockResolvedValueOnce("checksums");
      mockReadFileSync((filePath) => {
        if (filePath === "checksums") {
          return "0000000000000000000000000000000000000000000000000000000000000000  atmos_1.222.0_linux_amd64";
        }

        return Buffer.from("payload");
      });

      await expect(
        installer.installAtmosVersion(versionInfoWithChecksum, "token test-token", "x64", false)
      ).rejects.toThrow("Checksum mismatch");

      expect(io.rmRF).toHaveBeenCalledWith("checksums");
      expect(io.rmRF).toHaveBeenCalledWith("downloaded-atmos");
      expect(io.cp).not.toHaveBeenCalled();
    });

    it("skips checksum verification when configured", async () => {
      setupInstallSpies("linux");

      await installer.installAtmosVersion(versionInfoWithChecksum, undefined, "x64", false, "skip");

      expect(tc.downloadTool).toHaveBeenCalledTimes(1);
      expect(core.info).toHaveBeenCalledWith("Skipping checksum verification for atmos_1.222.0_linux_amd64.");
    });

    it("warns when checksum assets are missing by default", async () => {
      setupInstallSpies("linux");

      await installer.installAtmosVersion(versionInfo, undefined, "x64", false);

      expect(core.warning).toHaveBeenCalledWith(
        "No SHA256SUMS asset found for v1.222.0; skipping checksum verification."
      );
    });

    it("fails when checksum assets are missing in enforce mode", async () => {
      setupInstallSpies("linux");

      await expect(installer.installAtmosVersion(versionInfo, undefined, "x64", false, "enforce")).rejects.toThrow(
        "No SHA256SUMS asset found"
      );
    });

    it("installs the Unix wrapper command as atmos", async () => {
      setupInstallSpies("linux");

      await installer.installAtmosVersion(versionInfo, undefined, "x64", true);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        path.join(atmosInstallPath, "atmos"),
        "#!/usr/bin/env node\n\ncompiled wrapper",
        "utf8"
      );
      expect(fs.chmodSync).toHaveBeenCalledWith(path.join(atmosInstallPath, "atmos"), 0o775);
      expect(core.exportVariable).toHaveBeenCalledWith("ATMOS_CLI_PATH", atmosInstallPath);
    });

    it("installs the Windows wrapper JavaScript and command shim", async () => {
      setupInstallSpies("win32");

      await installer.installAtmosVersion(versionInfo, undefined, "x64", true);

      expect(fs.writeFileSync).toHaveBeenCalledWith(
        path.join(atmosInstallPath, "atmos-wrapper.js"),
        "compiled wrapper",
        "utf8"
      );
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        path.join(atmosInstallPath, "atmos.cmd"),
        '@echo off\r\nnode "%~dp0atmos-wrapper.js" %*\r\n',
        "utf8"
      );
      expect(core.exportVariable).toHaveBeenCalledWith("ATMOS_CLI_PATH", atmosInstallPath);
    });
  });

  describe("tool cache", () => {
    beforeEach(() => {
      mockPlatform("linux");
      jest.spyOn(tc, "find").mockReturnValue("/cache/atmos");
    });

    it("uses the native cache namespace without wrapper", async () => {
      await installer.getAtmos("latest", undefined, "x64", false);

      expect(tc.find).toHaveBeenCalledWith("atmos-native", "v1.222.0", "x64");
      expect(core.addPath).toHaveBeenCalledWith("/cache/atmos");
      expect(core.exportVariable).not.toHaveBeenCalled();
    });

    it("uses a separate cache namespace with wrapper", async () => {
      await installer.getAtmos("latest", undefined, "x64", true);

      expect(tc.find).toHaveBeenCalledWith("atmos-wrapper", "v1.222.0", "x64");
      expect(core.exportVariable).toHaveBeenCalledWith("ATMOS_CLI_PATH", "/cache/atmos");
      expect(core.addPath).toHaveBeenCalledWith("/cache/atmos");
    });

    it("installs and caches when no cached tool exists", async () => {
      jest.spyOn(tc, "find").mockReturnValue("");
      jest.spyOn(tc, "cacheDir").mockResolvedValue("/cache/atmos");
      jest.spyOn(tc, "downloadTool").mockResolvedValueOnce("downloaded-atmos").mockResolvedValueOnce("checksums");
      jest.spyOn(io, "mkdirP").mockResolvedValue();
      jest.spyOn(io, "cp").mockResolvedValue();
      jest.spyOn(io, "rmRF").mockResolvedValue();
      jest.spyOn(fs, "chmodSync").mockReturnValue();
      mockReadFileSync((filePath) => {
        if (filePath === "checksums") {
          return "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5  atmos_1.222.0_linux_amd64";
        }

        return Buffer.from("payload");
      });

      await installer.getAtmos("latest", "token test-token", "x64", false, "warn");

      expect(tc.cacheDir).toHaveBeenCalledWith(atmosInstallPath, "atmos-native", "v1.222.0", "x64");
      expect(core.addPath).toHaveBeenCalledWith("/cache/atmos");
    });

    it("installs and caches when no cached tool exists, with wrapper enabled", async () => {
      jest.spyOn(tc, "find").mockReturnValue("");
      jest.spyOn(tc, "cacheDir").mockResolvedValue("/cache/atmos-wrapped");
      setupInstallSpies("linux");

      await installer.getAtmos("latest", "token test-token", "x64", true, "skip");

      expect(tc.cacheDir).toHaveBeenCalledWith(atmosInstallPath, "atmos-wrapper", "v1.222.0", "x64");
      // exportVariable fires twice on a fresh wrapped install: once in installWrapperBin
      // (pre-cache atmosInstallPath - the "old" path from the bug report) and once in
      // configureInstalledPath after caching (the tool-cache copy - the "new" path).
      expect(core.exportVariable).toHaveBeenNthCalledWith(1, "ATMOS_CLI_PATH", atmosInstallPath);
      expect(core.exportVariable).toHaveBeenNthCalledWith(2, "ATMOS_CLI_PATH", "/cache/atmos-wrapped");
      expect(core.addPath).toHaveBeenCalledWith("/cache/atmos-wrapped");
    });
  });

  describe("optimal cache usage", () => {
    beforeEach(() => {
      mockPlatform("linux");
    });

    it("serves a cached exact version without any GitHub request", async () => {
      jest.spyOn(tc, "find").mockReturnValue("/cache/atmos");

      const { info } = await installer.getAtmos("1.222.0", undefined, "x64", false);

      expect(info?.resolvedVersion).toEqual("v1.222.0");
      expect(mockGetReleaseByTag).not.toHaveBeenCalled();
      expect(mockGetLatestRelease).not.toHaveBeenCalled();
      expect(mockPaginateIterator).not.toHaveBeenCalled();
    });

    it("fetches an uncached exact version with a single tagged request", async () => {
      jest.spyOn(tc, "find").mockReturnValue("");
      jest.spyOn(tc, "cacheDir").mockResolvedValue("/cache/atmos");
      setupInstallSpies("linux");

      await installer.getAtmos("1.222.0", undefined, "x64", false, "skip");

      expect(mockGetReleaseByTag).toHaveBeenCalledWith({ owner: "cloudposse", repo: "atmos", tag: "v1.222.0" });
      expect(mockPaginateIterator).not.toHaveBeenCalled();
    });

    it("fetches `latest` with a single request", async () => {
      await installer.getMatchingVersion("latest", undefined, "x64");

      expect(mockGetLatestRelease).toHaveBeenCalledTimes(1);
      expect(mockPaginateIterator).not.toHaveBeenCalled();
    });

    it("stops paginating a range at the first matching page", async () => {
      let pagesFetched = 0;
      mockPaginateIterator.mockImplementation(async function* paginateReleases() {
        pagesFetched++;
        yield { data: [githubRelease] };
        pagesFetched++;
        yield { data: [githubRelease] };
      });

      await installer.getMatchingVersion("1.x", undefined, "x64");

      expect(mockPaginateIterator).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ per_page: 100 }));
      expect(pagesFetched).toBe(1);
    });

    it("falls back to pagination when a tagged lookup 404s", async () => {
      mockGetReleaseByTag.mockRejectedValueOnce(Object.assign(Object.create(RequestError.prototype), { status: 404 }));

      const info = await installer.getMatchingVersion("1.222.0", undefined, "x64");

      expect(mockPaginateIterator).toHaveBeenCalled();
      expect(info?.resolvedVersion).toEqual("v1.222.0");
    });

    it("rethrows non-404 errors instead of paginating", async () => {
      const error = Object.assign(Object.create(RequestError.prototype), { status: 403 });
      mockGetReleaseByTag.mockRejectedValueOnce(error);

      await expect(installer.getMatchingVersion("1.222.0", undefined, "x64")).rejects.toBe(error);
      expect(mockPaginateIterator).not.toHaveBeenCalled();
    });

    it("falls back to pagination when `latest` lacks a matching asset", async () => {
      mockGetLatestRelease.mockResolvedValueOnce({ data: githubRelease });
      mockPaginateIterator.mockImplementation(async function* paginateReleases() {
        yield { data: [githubReleaseArm] };
      });

      const info = await installer.getMatchingVersion("latest", undefined, "arm64");

      expect(mockPaginateIterator).toHaveBeenCalled();
      expect(info?.downloadUrl).toEqual("https://example.test/linux-arm64");
    });
  });

  describe("run", () => {
    beforeEach(() => {
      jest.mocked(core.getBooleanInput).mockImplementation((name) => name === "install");
    });

    it.each([
      ["", ".tool-versions", "1.2.3"],
      ["latest", ".tool-versions", "latest"],
      ["", "", "latest"]
    ])("resolves version %j with file %j to %j", async (explicit, file, expected) => {
      jest.spyOn(core, "getInput").mockImplementation((name) => {
        if (name === "atmos-version") return explicit;
        if (name === "atmos-version-file") return file;
        return "";
      });
      mockReadFileSync(() => "atmos 1.2.3");
      const install = jest
        .spyOn(installer, "getAtmos")
        .mockResolvedValue({ toolPath: "/cache/atmos", info: versionInfo });

      await run();

      expect(install.mock.calls[0][0]).toBe(expected);
      if (explicit || !file) expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    it.each([false, true])("runs toolchain install with wrapper=%s", async (wrapped) => {
      jest.spyOn(core, "getInput").mockImplementation((name) => (name === "install-wrapper" ? String(wrapped) : ""));
      jest.spyOn(core, "getBooleanInput").mockReturnValue(true);
      const toolPath = path.resolve("tool cache");
      jest.spyOn(installer, "getAtmos").mockResolvedValue({ toolPath, info: versionInfo });
      const execute = jest.spyOn(childProcess, "execFileSync").mockReturnValue(Buffer.alloc(0));

      await run();

      const name = wrapped ? "atmos-bin" : "atmos";
      expect(execute).toHaveBeenCalledWith(
        path.join(toolPath, process.platform === "win32" ? name + ".exe" : name),
        ["toolchain", "install"],
        { stdio: "inherit" }
      );
    });

    it("fails setup if toolchain installation fails", async () => {
      jest.mocked(core.getBooleanInput).mockReturnValue(true);
      jest.spyOn(core, "getInput").mockReturnValue("");
      jest.spyOn(installer, "getAtmos").mockResolvedValue({ toolPath: "/cache/atmos", info: versionInfo });
      jest.spyOn(childProcess, "execFileSync").mockImplementation(() => {
        throw new Error("toolchain install failed");
      });

      await run();

      expect(core.setFailed).toHaveBeenCalledWith("toolchain install failed");
    });

    it("resolves the image from .tool-versions without installing anything", async () => {
      jest.mocked(core.getBooleanInput).mockImplementation((name) => name === "install-toolchain");
      jest.mocked(core.getInput).mockImplementation((name) => (name === "atmos-version-file" ? ".tool-versions" : ""));
      mockReadFileSync(() => "atmos 1.222.0");
      const resolve = jest.spyOn(installer, "resolveAtmosVersion").mockResolvedValue(versionInfo);
      const install = jest.spyOn(installer, "getAtmos");
      const execute = jest.spyOn(childProcess, "execFileSync");

      await run();

      expect(resolve).toHaveBeenCalledWith("1.222.0", undefined, os.arch());
      expect(core.setOutput).toHaveBeenCalledWith("atmos-version", "v1.222.0");
      expect(core.setOutput).toHaveBeenCalledWith("atmos-image", "ghcr.io/cloudposse/atmos:1.222.0");
      expect(install).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it("sets the resolved version output", async () => {
      const execute = jest.spyOn(childProcess, "execFileSync").mockReturnValue(Buffer.alloc(0));
      jest
        .spyOn(core, "getInput")
        .mockReturnValueOnce("latest")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("false")
        .mockReturnValueOnce("");
      jest.spyOn(os, "arch").mockReturnValue("x64");
      jest.spyOn(installer, "getAtmos").mockResolvedValue({
        toolPath: "/cache/atmos",
        info: versionInfo
      });

      await run();

      expect(execute).not.toHaveBeenCalled();
      expect(core.setOutput).toHaveBeenCalledWith("atmos-version", "v1.222.0");
    });

    it("fails the action when setup throws", async () => {
      jest
        .spyOn(core, "getInput")
        .mockReturnValueOnce("latest")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("true")
        .mockReturnValueOnce("");
      jest.spyOn(os, "arch").mockReturnValue("x64");
      jest.spyOn(installer, "getAtmos").mockRejectedValue(new Error("boom"));

      await run();

      expect(core.setFailed).toHaveBeenCalledWith("boom");
    });

    it("passes token auth and checksum-validation through to the installer", async () => {
      jest
        .spyOn(core, "getInput")
        .mockReturnValueOnce("latest")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("arm64")
        .mockReturnValueOnce("true")
        .mockReturnValueOnce("enforce")
        .mockReturnValueOnce("github-token");
      jest.spyOn(installer, "getAtmos").mockResolvedValue({
        toolPath: "/cache/atmos",
        info: versionInfo
      });

      await run();

      expect(installer.getAtmos).toHaveBeenCalledWith("latest", "token github-token", "arm64", true, "enforce");
    });
  });

  describe("system helpers", () => {
    it.each`
      arch       | expected
      ${"x64"}   | ${"amd64"}
      ${"x32"}   | ${"386"}
      ${"arm"}   | ${"armv6l"}
      ${"arm64"} | ${"arm64"}
    `("maps $arch to $expected", ({ arch, expected }) => {
      expect(sys.getArch(arch)).toEqual(expected);
    });

    it("normalizes Windows platforms", () => {
      mockPlatform("win32");

      expect(sys.isWindows()).toEqual(true);
      expect(sys.getPlatform()).toEqual("windows");
    });
  });
});
