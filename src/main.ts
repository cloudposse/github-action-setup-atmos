import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import * as core from "@actions/core";
import * as semver from "semver";

import { getAtmosBinaryName } from "./atmos-bin";
import * as installer from "./installer";

// Parses `.tool-versions` content (asdf/mise format) and returns the atmos
// version, or an empty string when none is declared. Lines look like
// `atmos 1.15.0`; comments (`#`) and blank lines are ignored.
export const parseToolVersions = (content: string): string => {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const [tool, version] = trimmed.split("#", 1)[0].trim().split(/\s+/);

    if ((tool === "atmos" || tool === "cloudposse/atmos") && version) {
      return version;
    }
  }

  return "";
};

// Returns the first non-empty, non-comment line of a plain version file
// (e.g. `.atmos-version`), or an empty string when there is none.
const parsePlainVersion = (content: string): string => {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (trimmed && !trimmed.startsWith("#")) {
      return trimmed === "latest" || semver.validRange(trimmed) ? trimmed : "";
    }
  }

  return "";
};

// Reads an atmos version from a version file. Supports the asdf/mise
// `.tool-versions` format (an `atmos <version>` line) and a plain version file
// whose contents are the version string (e.g. `.atmos-version`).
export const getVersionFromFile = (filePath: string, required = true): string => {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (!required) return "";
      throw new Error(`The atmos-version-file '${filePath}' does not exist`);
    }
    throw error;
  }
  let version = parseToolVersions(content);
  if (!version && path.basename(filePath) !== ".tool-versions") {
    version = parsePlainVersion(content);
  }

  if (!version && required) {
    throw new Error(`No atmos version found in '${filePath}'`);
  }

  return version;
};

const setVersionOutputs = (version: string) => {
  core.setOutput("atmos-version", version);
  core.setOutput("atmos-image", `ghcr.io/cloudposse/atmos:${version.replace(/^v/, "")}`);
};

export const run = async () => {
  try {
    let versionSpec = core.getInput("atmos-version");
    const versionFile = core.getInput("atmos-version-file");

    if (versionSpec && versionFile) {
      core.warning(
        "Both 'atmos-version' and 'atmos-version-file' inputs are specified, only 'atmos-version' will be used."
      );
    }
    if (!versionSpec) {
      const file = versionFile || path.resolve(process.env.GITHUB_WORKSPACE || ".", ".tool-versions");
      versionSpec = getVersionFromFile(file, Boolean(versionFile));
      if (versionSpec) core.info(`Resolved atmos version '${versionSpec}' from '${file}'`);
    }

    versionSpec ||= "latest";
    core.info(`Setup atmos version spec ${versionSpec}`);

    const arch = core.getInput("architecture") || os.arch();
    const installWrapper = core.getInput("install-wrapper") === "true";
    const checksumValidation = installer.parseChecksumValidationMode(core.getInput("checksum-validation"));

    const token = core.getInput("token");
    const auth = !token ? undefined : `token ${token}`;

    if (!core.getBooleanInput("install")) {
      const info = await installer.resolveAtmosVersion(versionSpec, auth, arch);
      setVersionOutputs(info.resolvedVersion);
      return;
    }

    const { toolPath, info } = await installer.getAtmos(versionSpec, auth, arch, installWrapper, checksumValidation);

    core.info(`Successfully set up Atmos version ${versionSpec} in ${toolPath}`);

    if (core.getBooleanInput("install-toolchain")) {
      core.info("Running atmos toolchain install");
      execFileSync(path.join(toolPath, getAtmosBinaryName(installWrapper)), ["toolchain", "install"], {
        stdio: "inherit"
      });
    }

    setVersionOutputs(info.resolvedVersion);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    core.setFailed(error instanceof Error ? error.message : `${error}`);
  }
};
