#!/bin/sh
# Run by the package manager once the ShowTrak Client package has been removed:
# postrm in the .deb, postun in the .rpm.
#
# Takes away the sudo rules that let the client start its administrator helper,
# one for each account it was installed for. Without the client, each would name a
# program that is not there any more. A rule for a copy of the client in another
# folder (from the .zip) is left alone.

# The .deb says what is happening; the .rpm how many versions are left. An update
# removes nothing.
case "$1" in
  remove | purge | 0) ;;
  *) exit 0 ;;
esac

for rule in /etc/sudoers.d/showtrak-client-helper-*; do
  [ -f "$rule" ] || continue
  if grep -q 'NOPASSWD: /usr/lib/showtrak-client/showtrak-client ' "$rule"; then
    rm -f "$rule"
  fi
done

exit 0
