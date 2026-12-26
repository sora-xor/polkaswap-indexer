#!/bin/sh
# Build a shell-free Node filesystem from the pinned Debian and Node inputs.
# The static base resolves both /lib and /lib64 to /usr/lib.
set -eu
root=/runtime
case "$(dpkg --print-architecture)" in
  amd64) triplet=x86_64-linux-gnu; loader=ld-linux-x86-64.so.2 ;;
  arm64) triplet=aarch64-linux-gnu; loader=ld-linux-aarch64.so.1 ;;
  *) echo 'Unsupported indexer architecture' >&2; exit 1 ;;
esac

# Debian backported both stream fixes to gcc-16 by 16.2.0-5.
# Recheck provenance and the version floor when switching source packages.
test "$(dpkg-query -W -f='${source:Package}' libstdc++6)" = gcc-16
dpkg --compare-versions "$(dpkg-query -W -f='${source:Version}' libstdc++6)" ge 16.2.0-5

install -d "$root/usr/lib/$triplet" "$root/var/lib/dpkg/status.d"
for library in "$loader" libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 librt.so.1 \
    libutil.so.1 libresolv.so.2 libnss_dns.so.2 libnss_files.so.2 libgcc_s.so.1 libstdc++.so.6; do
  install -m 0755 "/usr/lib/$triplet/$library" "$root/usr/lib/$triplet/$library"
done
ln -s "$triplet/$loader" "$root/usr/lib/$loader"

# Keep the source package identifiers, license notices and license texts with the binaries.
for package in libc6 libgcc-s1 libstdc++6; do
  dpkg-query -s "$package" > "$root/var/lib/dpkg/status.d/$package"
  install -Dm644 "/usr/share/doc/$package/copyright" "$root/usr/share/doc/$package/copyright"
done
cp -a /usr/share/common-licenses "$root/usr/share/"
install -Dm644 /usr/local/LICENSE "$root/usr/share/doc/node/LICENSE"
install -Dm755 /usr/local/bin/node "$root/usr/local/bin/node"
install -d "$root/etc" "$root/opt/kasumi"
install -d -o 1000 -g 1000 "$root/data" "$root/home/node"
echo 'node:x:1000:1000:Node:/home/node:/sbin/nologin' > "$root/etc/passwd"
echo 'node:x:1000:' > "$root/etc/group"
