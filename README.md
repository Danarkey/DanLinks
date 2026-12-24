# DanLinks

Search Pokémon VGC teams: https://danarkey.github.io/DanLinks/

## How the teams get here

`sync.mjs` reads the public VGCPastes spreadsheet and writes one JSON file per regulation, plus `formats.json`, which lists the regulations the site shows. New Champions regulations are picked up automatically.

The "Sync teams" GitHub Action runs it twice a day. To run it now, open the Actions tab, choose "Sync teams", then "Run workflow". To run it on your computer, use `node sync.mjs` (Node 18 or later, nothing to install).

If a tab comes back broken or more than 10% smaller than last time, the script keeps the existing file and marks the run as failed. If a drop is genuine, delete that regulation's `pastes` file and run it again.

Regulations I, H and F are no longer updated.
