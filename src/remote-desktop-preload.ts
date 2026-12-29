// Preload for the hidden page of the Remote Desktop capture host: one channel
// each way, to and from the process that holds the connection to the server.
import { contextBridge, ipcRenderer } from 'electron';

import type { RemoteDesktopCaptureAPI, ToCapturePage } from './UI/types/remote-desktop-capture';

const API: RemoteDesktopCaptureAPI = {
  Send: (Message) => ipcRenderer.send('RemoteDesktopCapture', Message),
  OnMessage: (Callback) => {
    ipcRenderer.on('RemoteDesktopCapture', (_Event, Message: ToCapturePage) => Callback(Message));
  },
};

contextBridge.exposeInMainWorld('RemoteDesktopCaptureAPI', API);
