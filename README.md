# YiJu AI Test

**YiJu AI Test** is an intelligent testing platform for the development, testing, and evaluation of AI-powered terminal devices. It brings device management, test cases, task execution, test corpora, and AI evaluation configuration into one workflow, helping teams validate AI interaction and task performance across different scenarios.

**English** · [简体中文](README.zh-CN.md)

---

## Project Overview

Testing an AI terminal involves more than checking whether an application launches or a button responds. It also requires validating whether the device understands user instructions, processes the supplied content, and produces an expected result.

YiJu AI Test organizes this work into connected but independent areas:

- **Test execution** — run device tasks based on test cases and execution plans.
- **Execution records** — retain operation traces, screenshots, videos, and run information.
- **AI evaluation** — assess task performance using the task input, actual output, and configured evaluation criteria.
- **Test corpus management** — organize text, images, audio, video, and file-based test materials.

Execution and AI evaluation are separate stages. Execution completes the task and produces results; evaluation analyzes those results against configured criteria.

## Key Capabilities

### 1. Device and Connection Management

- Manage test devices and their connection status.
- Run tests through the connection methods supported by each device.
- Provide device integration and adaptation for Android, HarmonyOS, and related terminal environments.
- Available capabilities depend on the device and its connection implementation.

### 2. Test Cases and Execution Orchestration

- Organize test cases into test suites.
- Describe AI-oriented tasks with natural-language step trees.
- Use execution plans to orchestrate deterministic actions, such as launching applications, navigating interfaces, and playing audio.
- Combine AI-driven steps with deterministic operations in one test workflow.
- Retain task execution records for review and analysis.

### 3. Test Corpus Management

Manage reusable materials used by test tasks:

| Corpus type | Typical use |
| --- | --- |
| Text | Instructions, question-and-answer content, knowledge tests |
| Image | Image understanding, recognition, visual question answering |
| Audio | Voice instructions, translation materials, audio understanding |
| Video | Video understanding and related test materials |
| File | Document understanding and file processing |

Corpus items can be selected and referenced in test configuration. Audio transcript text can be displayed or used in evaluation workflows; automatic speech recognition is not a required prerequisite.

### 4. AI Evaluation Configuration

- Organize evaluation configurations by scenarios such as AI Learning, AI Office, AI Life, AI Imaging, and AI Social.
- Select evaluation rule sets by function and level.
- Configure scoring dimensions, score ranges, and evaluation criteria.
- Associate evaluation configurations with test cases to support result assessment.

### 5. Run History and Result Traceability

- Review task execution history and run status.
- Analyze task behavior using screenshots, videos, and execution information.
- Keep test input, expected result, and actual output conceptually separate.
- Provide a data foundation for AI evaluation and issue analysis.

### 6. Model Configuration

- Manage models through a model repository.
- Connect models through OpenAI-compatible APIs.
- Configure cloud-hosted or local model services according to the deployment environment.

---

## Technology Stack

| Layer | Technology |
| --- | --- |
| Frontend | React, TypeScript, Vite |
| Backend | Python, FastAPI |
| Data storage | SQLite, SQLAlchemy |
| Device communication | Device-specific connection and communication methods |
| AI models | Models connected through the model configuration layer |

The project uses a separated frontend/backend architecture. The frontend provides test management and result visualization; the backend handles business APIs, task orchestration, persistence, and device communication.

## Local Development

The current development workflow runs locally and does not require Docker.

### Prerequisites

- Windows 10/11
- Python 3.10+ or a version compatible with the project dependencies
- Node.js 18+
- npm
- Device-specific drivers, debugging tools, and connection setup as required by the target device

### Start the backend

From the project root, open PowerShell:

```powershell
cd backend
python -m uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

If you use a dedicated Conda environment, activate it before starting the backend.

### Start the frontend

Open another PowerShell window:

```powershell
cd frontend
npm install
npm run dev
```

Default development URLs:

- Frontend: http://localhost:5173
- Backend: http://localhost:8000

> Actual ports and URLs depend on local configuration. For access from a physical device, use the computer's LAN IP address and ensure the network and firewall permit the connection.

## Repository Layout

```text
YiJu-AI-Test/
├── backend/       # FastAPI backend, device integration, and business APIs
├── frontend/      # React + TypeScript frontend
├── android/       # Android-related project
├── docs/          # Project documentation
└── README.zh-CN.md
```

## Design Principles

- **Separate execution from evaluation** — task execution and AI evaluation are independent stages connected by task results.
- **Separate instructions from content** — distinguish the task instruction from the material being processed.
- **Combine deterministic operations with AI** — use explicit execution steps for deterministic actions and AI for semantic understanding and complex interaction.
- **Make results traceable** — retain task processes and result data for reproduction, analysis, and evaluation.
- **Expand terminal support incrementally** — add device support according to real connection capabilities.

## Project Status

This repository is under active development. Supported device types, connection methods, and test capabilities may differ. Refer to the current implementation and validation on actual devices for the latest support status.
