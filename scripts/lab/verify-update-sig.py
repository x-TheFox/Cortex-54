# Verify a Tauri updater (minisign) signature against the pubkey in tauri.conf.json.
import base64, hashlib, json, sys
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
conf, manifest, plat, blob = sys.argv[1:5]
pub_txt = base64.b64decode(json.load(open(conf))["plugins"]["updater"]["pubkey"]).decode()
pk = base64.b64decode(pub_txt.strip().splitlines()[-1])  # alg(2) keyid(8) key(32)
sig_txt = base64.b64decode(json.load(open(manifest))["platforms"][plat]["signature"]).decode().splitlines()
sig = base64.b64decode(sig_txt[1]); trusted = sig_txt[2].split(":",1)[1].strip(); gsig = base64.b64decode(sig_txt[3])
assert sig[2:10] == pk[2:10], "key id mismatch"
data = open(blob, "rb").read()
msg = hashlib.blake2b(data, digest_size=64).digest() if sig[:2] == b"ED" else data
k = Ed25519PublicKey.from_public_bytes(pk[10:])
k.verify(sig[10:], msg); k.verify(gsig, sig[10:] + trusted.encode())
print("OK", plat, "key", pk[2:10][::-1].hex().upper(), "|", trusted)
try:
    k.verify(sig[10:], hashlib.blake2b(data + b"x", digest_size=64).digest()); print("TAMPER NOT DETECTED")
except Exception: print("tampered copy rejected")
