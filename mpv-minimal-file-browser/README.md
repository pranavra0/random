My file browser for mpv

This script uses mpv's own native selection menu. It starts in the current
video's folder, or ~/Downloads when no local video is open. Folders are listed
first, episode numbers are naturally sorted, and typing filters the list.


INSTALL

1. Copy minimal-file-browser.lua into the scripts directory.

2. Optionally copy minimal-file-browser.conf into the script-opts directory.

The browser also sets autocreate-playlist=same whenever it opens a file.

USAGE

  Ctrl+o       Open the browser
  Up / Down    Select an item
  Enter        Open a folder or play a file
  Type         Fuzzy-search the current list
  Esc          Close the browser
