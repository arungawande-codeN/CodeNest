# CodeNest: a live collaborative code editor

CodeNest is a code editor that runs in the browser. Many people can open the same room and edit the same code together. Everyone sees the others' typing and cursors as it happens. An **AI Helper** underlines mistakes and suggests fixes.

**Live site:** https://codenest-6z4e.onrender.com. Hosted on Render, which redeploys automatically on every push to `main`.

## Run it

```powershell
npm install
npm start
```

Then open **http://localhost:3000**. The server also prints a `http://192.168.x.x:3000` address. Other people on the same Wi-Fi or LAN can open that address to join.

## How to use it

1. Open the site and enter your name. A room is created for you, for example `?room=k3x9ab`.
2. Click **Invite** to copy the room link and send it to your teammates.
3. Everyone in the room edits the same file live. You see each person's coloured cursor with their name on it.
4. Choose the language from the drop-down: C++, C, Java, Python, JavaScript or TypeScript. The change applies for everyone in the room.
5. Mistakes get a wavy underline. To fix one, do any of these:
   - hover the underline to read the suggestion
   - press `Ctrl + .` (or click the lightbulb) and apply the quick fix
   - click **Fix** in the AI Helper panel on the right
6. Click **▶ Run** (or press **Ctrl+Enter**) to compile and run the code. The output appears in the **Output** panel under the editor, and everyone in the room sees it. Put any keyboard input the program needs (for `cin`, `scanf`, `input()`, `Scanner`) in the **Input** box before running. Compile errors are also underlined in the code.
7. **Ctrl+Z** undoes only *your own* edits, never a teammate's.
8. Code is saved in `data/`, so a room keeps its code after a server restart.

## Running code (built-in compiler)

The server compiles and runs the code with the tools installed on it:

| Language | Tool used | Needs on the server |
|---|---|---|
| C++ | `g++ -std=c++14` | g++ (MinGW on Windows) |
| C | `gcc -std=c11` | gcc |
| Java | `javac` + `java` (the class name is detected automatically) | JDK |
| Python | `python` / `python3` | Python 3 |
| JavaScript | Node.js | already there |
| TypeScript | esbuild → Node.js | already there |

Safety limits: each program runs in its own temporary folder, and is stopped after **5 seconds**. Output is capped at 64 KB, and at most 3 programs run at the same time. On Linux (the Docker image), memory is also capped at 256 MB. Programs read input from the Input box only; typing into a program while it runs is not supported.

When hosting, use the included **`Dockerfile`**. It installs g++, gcc, Java and Python so the Run button works online. It runs programs as a non-root user inside the container.

## The AI Helper

| Layer | What it catches | Needs |
|---|---|---|
| **Instant checker** (in the browser) | Misspelled keywords and library names (`retrun`, `pritn`, `iostrem`, `fucntion`, `Strng`), wrong capitalisation (`true` in Python, `system` in Java), missing `;` (C/C++/Java), missing `:` (Python), and unbalanced brackets | Nothing. It works offline. |
| **Claude review** (on the server) | Deeper problems: wrong API names, type errors and logic bugs. Each one comes with a suggested fix. | An Anthropic API key |

Monaco's own JavaScript and TypeScript error checking also shows up in the same panel.

### Turning on Claude review

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
npm start
```

With the key set, the server reviews the room's code each time typing pauses. One review runs per room, at most once every 8 seconds, and the results go to everyone in the room. Anyone can switch **Claude auto-review** off or click **Review now**. The server uses `claude-opus-5-5` by default. To use another model, set `CODENEST_MODEL`. To turn Claude review off completely, set `CODENEST_AI=off`.

## Project layout

```
server.js         Express + Socket.IO server: rooms, Yjs sync, saving, AI review scheduling
ai.js             Claude review (structured JSON output -> underlines + fixes)
runner.js         Compiles and runs code (C, C++, Java, Python, JS, TS) with time/output limits
Dockerfile        Hosting image with all compilers installed
client/main.js    Browser app: Monaco <-> Yjs binding, cursors, problems panel, quick fixes
client/checker.js Instant offline keyword/syntax checker
public/           index.html, style.css, built app.bundle.js
```

Real-time editing uses **Yjs**, a CRDT. When two people type at the same spot at the same time, their edits merge cleanly and nobody's work is overwritten.
