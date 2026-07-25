# Pinned RustDesk installer

Put the RustDesk Windows MSI here as `rustdesk.msi`. Caddy serves this directory at
`https://<your-hostname>/dist/`, and endpoints download the installer from there
during provisioning.

Two reasons not to have endpoints fetch it from GitHub directly:

1. **You choose the version.** A client site's endpoints all get the build you
   tested, not whatever is newest that day.
2. **It works on restricted networks.** Some sites block GitHub; they can still
   reach your host.

```bash
# Pick a release: https://github.com/rustdesk/rustdesk/releases
curl -LO https://github.com/rustdesk/rustdesk/releases/download/1.3.7/rustdesk-1.3.7-x86_64.msi
mv rustdesk-1.3.7-x86_64.msi rustdesk.msi
sha256sum rustdesk.msi
```

Put that hash in `A1M_RUSTDESK_MSI_SHA256`. `provision.ps1` verifies it and aborts
before installing anything on a mismatch — which is what stops a tampered download
from becoming code execution on every endpoint you support. The hash is optional;
leaving it unset logs that verification was skipped.

The MSI itself is not committed (see `.gitignore`).
