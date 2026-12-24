// What a VM of the page starts from with no options set. scripts/build-web.ts
// boots one the same way for the snapshot it ships, which serves only a VM
// with these.

export const BROWSER_CWD = "/files";
export const BROWSER_PROPS: Record<string, string> = {
  "java.io.tmpdir": "/tmp",
  "user.home": "/files",
  // System.loadLibrary would warn about native access, but its libraries are the page's JS modules
  "jdk.module.enable.native.access.0": "ALL-UNNAMED",
};
// the boot.pack entry holding the snapshot
export const BOOT_SNAPSHOT = "/boot.snapshot";
