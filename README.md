# InterviewPilot

AI-powered interview practice assistant with real-time audio processing, speech-to-text via Faster-Whisper, and local LLM coaching via Ollama.

> **Educational Project** — Built to learn Electron architecture, IPC communication, Web Audio API, speech-to-text pipelines, and local LLM integration.

---

## Features

- 🎤 **Dual-Channel Audio Capture** — Separate Windows WASAPI speaker loopback (`Channel A`) and candidate microphone (`Channel B`) with PCM cross-correlation echo suppression
- 🗣️ **Hybrid Speech-to-Text** — Groq `whisper-large-v3-turbo` / `whisper-large-v3` with automatic offline `faster-whisper` fallback (`npm run setup:whisper`)
- 🧠 **Real-Time Turn & RAG Engine** — Adaptive endpointing, barge-in fencing, hybrid BM25 + MiniLM ONNX retrieval, and anti-hallucination claim verification
- 📱 **USB Android Companion** — Persistent headless companion mode (`npm run companion`) over ADB reverse port forwarding with 180° flip UI & smart scrolling
- 🤖 **AI Coaching** — Multi-key Groq pool (`openai/gpt-oss-120b`) or local Ollama suggestions with STAR-format delivery
- 📊 **Session Observability** — Rolling ASR/LLM p50/p95 latency, channel health, and acceptance gates via `GET /api/metrics`
- 📺 **WinRT Screen & Editor Context** — Native Windows OCR (`Windows.Media.Ocr`), 16x16 tile diffing, and VS Code bridge context synchronization
- 🔒 **Secure Architecture** — `contextIsolation: true`, `nodeIntegration: false`, token-authenticated mobile HTTP/WebSocket bridge, and secret masking

---

## Quick Start

### Prerequisites

| Requirement | Version | Check |
|---|---|---|
| Node.js | 18+ | `node --version` |
| npm | 9+ | `npm --version` |
| Python | 3.9+ | `python --version` |
| Ollama | Latest | `ollama --version` |

### 1. Clone & Install

```bash
git clone <repository-url>
cd InterviewPilot
npm install
```

### 2. Setup Ollama

```bash
# Start the Ollama server
ollama serve

# Pull the default model (in a separate terminal)
ollama pull qwen3.5:4b

# Verify the model is available
ollama list
```

The application connects to Ollama at `http://localhost:11434` by default. You can change this in Settings.

### 3. Setup Faster-Whisper (Optional)

```bash
# Install faster-whisper for speech-to-text
pip install faster-whisper

# Verify installation
python -c "import faster_whisper; print('OK')"
```

> **Note:** Faster-Whisper requires Python 3.9+ and will download the Whisper model (~150MB for `base`) on first use.

### 4. Run the Application

```bash
npm run dev
```

This starts:
1. **Vite dev server** (renderer) on `http://localhost:5173`
2. **TypeScript compiler** (main process) watching `src/main/`
3. **Electron** connecting to the Vite dev server

---

## Available Scripts

| Script | Description |
|---|---|
| `npm run dev` | Start development mode (Vite + Electron) |
| `npm run companion` | Start headless USB Android companion engine on `:3000` |
| `npm run setup:whisper` | Cache offline `faster-whisper` model (`tiny.en`) with byte-range resume |
| `npm run build` | Build main process + renderer for production |
| `npm run test` | Compile main process and run all `node --test` suites |
| `npm run eval` | Run automated end-to-end conversational grounding evaluation |
| `npm run package` | Build and package with electron-builder |
| `npm run lint` | Run ESLint on all source files |
| `npm run dev:vite` | Start Vite dev server only |
| `npm run dev:main` | Compile main process TypeScript only |

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                    Electron                          │
│                                                      │
│  ┌──────────────┐   IPC Bridge   ┌───────────────┐  │
│  │ Main Process │◄──────────────►│   Renderer    │  │
│  │              │   (preload.ts)  │  (React App)  │  │
│  │  ┌─────────┐ │                │               │  │
│  │  │ Ollama  │ │                │  ┌──────────┐ │  │
│  │  │ Service │─┼───► localhost   │  │  Pages   │ │  │
│  │  └─────────┘ │     :11434     │  ├──────────┤ │  │
│  │  ┌─────────┐ │                │  │Components│ │  │
│  │  │ Whisper │ │                │  ├──────────┤ │  │
│  │  │ Service │─┼───► Python     │  │  Hooks   │ │  │
│  │  └─────────┘ │                │  └──────────┘ │  │
│  │  ┌─────────┐ │                │               │  │
│  │  │ Storage │─┼───► JSON files │               │  │
│  │  └─────────┘ │                │               │  │
│  │  ┌─────────┐ │                │               │  │
│  │  │ Capture │ │                │               │  │
│  │  │Research │ │                │               │  │
│  │  └─────────┘ │                │               │  │
│  └──────────────┘                └───────────────┘  │
└─────────────────────────────────────────────────────┘
```

### Security Model

- **contextIsolation: true** — Renderer runs in an isolated context
- **nodeIntegration: false** — No direct Node.js API access in renderer
- **Preload bridge** — Only whitelisted IPC channels exposed via `contextBridge`
- **Typed IPC** — All channels defined as constants with TypeScript interfaces

---

## Project Structure

```
InterviewPilot/
├── package.json              # Dependencies and scripts
├── electron-builder.json     # Packaging configuration
├── vite.config.ts            # Vite config (renderer)
├── tsconfig.json             # TypeScript config (renderer)
├── tsconfig.main.json        # TypeScript config (main process)
├── tailwind.config.js        # TailwindCSS theme
├── index.html                # Vite entry HTML
│
├── src/
│   ├── shared/
│   │   └── types.ts          # Shared types, IPC channels, ElectronAPI interface
│   │
│   ├── main/                 # Electron Main Process
│   │   ├── main.ts           # Entry point, lifecycle, IPC handlers
│   │   ├── preload.ts        # Context bridge (secure IPC)
│   │   ├── windows/
│   │   │   ├── mainWindow.ts # Primary window factory
│   │   │   └── coachWindow.ts# Overlay window factory
│   │   └── services/
│   │       ├── ollamaService.ts         # Ollama HTTP client
│   │       ├── transcriptionService.ts  # Faster-Whisper integration
│   │       ├── storageService.ts        # JSON file persistence
│   │       └── captureResearchService.ts# Screen capture research
│   │
│   └── renderer/             # React Renderer Process
│       ├── main.tsx          # React entry point
│       ├── App.tsx           # Root component with router
│       ├── pages/
│       │   ├── HomePage.tsx       # Dashboard
│       │   ├── InterviewPage.tsx  # Interview practice
│       │   ├── SettingsPage.tsx   # Configuration
│       │   └── ResearchPage.tsx   # Capture research
│       ├── components/
│       │   ├── Sidebar.tsx        # Navigation sidebar
│       │   ├── StatusBar.tsx      # Bottom status bar
│       │   ├── TranscriptPanel.tsx# Live transcript view
│       │   ├── SuggestionsPanel.tsx# AI coaching panel
│       │   ├── ControlBar.tsx     # Recording controls
│       │   └── CaptureStatusPanel.tsx # Capture source grid
│       ├── hooks/
│       │   ├── useAudio.ts        # Microphone + recording
│       │   ├── useTranscription.ts# Transcript state
│       │   └── useOllama.ts       # AI suggestion generation
│       └── styles/
│           └── globals.css        # TailwindCSS + custom styles
│
├── data/
│   ├── profile.json          # User profile
│   └── sessions/             # Session recordings
│
└── database/
    └── schema.sql            # Optional SQLite schema
```

---

## IPC Channels

| Channel | Direction | Purpose |
|---|---|---|
| `audio:start` | Renderer → Main | Signal recording start |
| `audio:stop` | Renderer → Main | Signal recording stop |
| `audio:chunk` | Renderer → Main | Send audio for transcription |
| `transcription:update` | Main → Renderer | New transcript segment |
| `transcription:error` | Main → Renderer | Transcription error |
| `ollama:generate` | Renderer → Main | Request AI suggestion |
| `ollama:health` | Renderer → Main | Check Ollama status |
| `profile:get` / `profile:save` | Bidirectional | Profile CRUD |
| `settings:get` / `settings:update` | Bidirectional | Settings CRUD |
| `capture:getStatus` | Renderer → Main | Get capture info |
| `capture:setProtection` | Renderer → Main | Toggle protection |

---

## Troubleshooting

### Ollama not connecting

```bash
# Make sure Ollama is running
ollama serve

# Check if the model is downloaded
ollama list

# If the model is missing, pull it
ollama pull qwen3.5:4b

# Test the API directly
curl http://localhost:11434/api/tags
```

### Faster-Whisper errors

```bash
# Ensure Python 3.9+ is installed
python --version

# Install or reinstall faster-whisper
pip install --upgrade faster-whisper

# Test the import
python -c "from faster_whisper import WhisperModel; print('OK')"
```

### Microphone not working

- Ensure your OS allows microphone access for Electron apps
- Check Windows Privacy Settings → Microphone → Allow desktop apps
- Try selecting a different microphone in the Interview page controls

### Electron window is blank

```bash
# Ensure Vite dev server is running
npm run dev:vite

# In another terminal, verify it's accessible
curl http://localhost:5173
```

### Build errors

```bash
# Clean build artifacts and reinstall
rm -rf node_modules dist dist-electron
npm install
npm run build
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop Framework | Electron 33 |
| Frontend | React 18, TypeScript 5 |
| Styling | TailwindCSS 3 |
| Build Tool | Vite 6 |
| AI Backend | Ollama (local) |
| LLM Model | Qwen 3.5 4B |
| Speech-to-Text | Faster-Whisper (Python) |
| Storage | JSON files |
| Packaging | electron-builder |

---

## License

MIT
