const { app, BrowserWindow, ipcMain, Menu, dialog } = require('electron');
const path = require('path');

// Fix App Name in Menu
app.setName('PDF Windowed Presenter');

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 600,
        show: false, // Don't show until ready
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false, // For simple local file access/drag-drop without preload complexity for now
            webSecurity: false // allow loading local files
        },
        titleBarStyle: 'hidden', // macOS hidden title bar
        // Re-enabling overlay might help render them correctly, but let's try 'hiddenInset' or just standard hidden with trafficLightPosition if needed.
        // Actually, for 'hidden', the traffic lights are floating.
        // Let's set a explicit position to ensure they aren't off-screen.
        trafficLightPosition: { x: 10, y: 10 },
        autoHideMenuBar: true, // Windows/Linux
        backgroundColor: '#FFFFFF', // Changed to White to reduce flicker
        useContentSize: true // width/height will normally set the window size, this ensures content area matches if frames were involved, though we are frameless-ish.
    });

    // Show window as soon as it's ready
    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    ipcMain.on('show-traffic-lights', () => {
        if (mainWindow) mainWindow.setWindowButtonVisibility(true);
    });

    ipcMain.on('hide-traffic-lights', () => {
        if (mainWindow) mainWindow.setWindowButtonVisibility(false);
    });

    mainWindow.loadFile('index.html');
    mainWindow.setWindowButtonVisibility(false); // Start hidden

    // mainWindow.webContents.openDevTools();
}

// Custom Menu
const template = [
    {
        label: 'PDF Windowed Presenter',
        submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' }
        ]
    },
    {
        label: 'File',
        submenu: [
            {
                label: 'Open...',
                accelerator: 'CmdOrCtrl+O',
                click: async () => {
                    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
                        properties: ['openFile'],
                        filters: [{ name: 'PDFs', extensions: ['pdf'] }]
                    });
                    if (!canceled && filePaths.length > 0) {
                        mainWindow.webContents.send('file-opened', filePaths[0]);
                    }
                }
            }
        ]
    },
    {
        label: 'View',
        submenu: [
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' }
        ]
    },
    {
        label: 'Window',
        submenu: [
            { role: 'minimize' },
            { role: 'zoom' },
            { role: 'front' }
        ]
    }
];

const menu = Menu.buildFromTemplate(template);
Menu.setApplicationMenu(menu);

ipcMain.on('resize-me-please', (event, { width, height }) => {
    if (mainWindow) {
        // Lock aspect ratio
        const ratio = width / height;
        mainWindow.setAspectRatio(ratio);

        // Optional: Check screen size and clamp?
        // For now, trust the renderer (or the PDF size)
        mainWindow.setContentSize(Math.floor(width), Math.floor(height), true);
        mainWindow.center(); // Optional: re-center after resize? Maybe nice.

        // Notify renderer that resize is complete
        event.reply('resize-done');
    }
});

// IPC handler for renderer requesting open dialog
ipcMain.on('open-file-dialog', async (event) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'PDFs', extensions: ['pdf'] }]
    });
    if (!canceled && filePaths.length > 0) {
        mainWindow.webContents.send('file-opened', filePaths[0]);
    }
});

// Store file path if opened before app is ready
let pendingFilePath = null;

// Handle file opened via Finder (double-click or Open With)
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
        mainWindow.webContents.send('file-opened', filePath);
    } else {
        // Store for when window is ready
        pendingFilePath = filePath;
    }
});

app.whenReady().then(() => {
    createWindow();

    // If a file was opened before the window was ready, open it now
    if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.on('did-finish-load', () => {
            if (pendingFilePath && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('file-opened', pendingFilePath);
                pendingFilePath = null;
            }
        });
    }

    app.on('activate', function () {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});
