# Getting Started

This guide explains how to start YiJu AI Test locally on Windows and prepare an initial test workflow.

**English** · [简体中文](getting-started.zh-CN.md)

## 1. Prerequisites

- Windows 10/11
- A Python environment (a dedicated Conda environment is recommended)
- Node.js 18+ and npm
- A supported test terminal device
- Access to a model service and its API credentials

The current day-to-day development workflow runs locally and does not require Docker.

## 2. Start the backend

Open PowerShell and enter the backend directory:

```powershell
cd E:\gitdev\YiJu-AI-Test\backend
```

If you use Conda, activate the environment configured for this project, then start the server:

```powershell
python -m uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

The backend listens on port 8000 by default.

## 3. Start the frontend

Open another PowerShell window:

```powershell
cd E:\gitdev\YiJu-AI-Test\frontend
npm install
npm run dev
```

Default development URLs:

- Web interface: http://localhost:5173
- Backend API: http://localhost:8000

If your project is stored elsewhere, replace the paths in these commands with your actual directory.

## 4. Configure a model

Open the model configuration area under System Settings. Enter the connection details for your model service and select the model used for task execution.

Model names, endpoint URLs, credentials, and supported capabilities depend on the service you connect. Never commit real API keys to the Git repository.

## 5. Prepare a device

Open Device Management and follow the connection flow for the relevant device type.

Supported operations may vary by device type, operating-system version, and connection method. Follow the connection options and status messages shown in the current interface. Do not assume that Android connection instructions also apply to AI glasses or other terminals.

## 6. Create and run a test

A recommended first workflow:

1. Create a test suite and test case in the test case center.
2. Choose a step tree or execution plan to organize AI tasks and deterministic operations.
3. Maintain the required text, image, audio, video, or file materials in the corresponding corpus library.
4. Configure the task instruction and any content materials to be processed.
5. Select a test device and model, then start execution.
6. Review execution details, screenshots, videos, and result information in the task history.

## 7. Configure AI evaluation

Task execution and AI evaluation are separate stages.

Execution performs the configured test and produces task results. AI evaluation analyzes the associated task's input and actual output against the selected evaluation rules.

Evaluation rules can be organized by business scenario, function, and level, then associated with the relevant test case. The available dimensions and result data depend on the current implementation.

## 8. Common access issues

- Use `http://localhost:5173` to access the frontend on the development computer.
- When another device accesses a service running on your computer, use the computer's LAN IP address rather than `localhost`.
- If access fails, check that the services are running and that the listen address, firewall, and device network allow the connection.

---

## Documentation note

This guide describes the current local development and basic usage workflow. Device integration, task execution, corpus snapshots, and AI evaluation are being developed continuously. Refer to the current code and validation on actual devices for the supported scope.
