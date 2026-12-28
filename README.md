# ⚡ RootShare P2P

**Direct device-to-device file transfer with zero server storage**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![WebRTC](https://img.shields.io/badge/WebRTC-Enabled-green)](https://webrtc.org/)
[![Firebase](https://img.shields.io/badge/Firebase-RealTime-yellow)](https://firebase.google.com/)

## 🎯 Features

- ✨ **Modern Radar UI**: Visualize active rooms with a beautiful radar interface
- 🚀 **Direct Transfer**: Files go peer-to-peer, no middleman
- 📦 **Any File Size**: Received files stream straight to disk, so free storage is the limit, not memory
- 👥 **Multi-Device**: Up to 8 phones and computers in one room; each file goes to all of them
- ⏱️ **Live Progress**: Files and data left, speed, time remaining and time taken
- 🔁 **Auto Reconnect**: Dropped connections are rebuilt and transfers resume where they stopped
- 🔒 **Encrypted**: End-to-end encrypted via WebRTC
- ☁️ **No Storage**: Files are never stored on any server
- 📱 **Responsive Design**: Works perfectly on mobile and desktop
- 🌓 **Light/Dark Theme**: Choose your preferred theme

## 🚀 Quick Start

### Option 1: Use Online Version

Visit [RootShare P2P](https://bijoyknath999.github.io/Root-Share) (replace with your GitHub Pages URL)

### Option 2: Self-Host

1. **Clone or download** this repository
2. **Serve the folder** over HTTPS (GitHub Pages, any web host) or `python3 -m http.server` for local testing
3. **Create a room** and share the code with your peer
4. **Select files** to send and start sharing!

### Option 3: cPanel

1. In **File Manager**, open `public_html` (or a subfolder such as `public_html/share`).
2. Upload `rootshare-cpanel.zip` and **Extract** it. Turn on **Settings → Show Hidden Files** to see `.htaccess`. If the folder already has one, merge the two instead of overwriting it.
3. Make sure SSL is active for the domain (**SSL/TLS Status → Run AutoSSL**), then open `https://your-domain/`.

The zip holds `index.html`, `app.js`, `store-worker.js`, `style.css` and `.htaccess`. Rebuild it after changes:

```bash
zip rootshare-cpanel.zip index.html app.js store-worker.js style.css .htaccess
```

After editing `app.js`, `store-worker.js` or `style.css`, raise the `?v=` number where it is loaded so browsers fetch the new copy.

## 🎮 How It Works

1. **Create a Room**: Click "Create Room" to generate a unique 6-character code
2. **Share the Code**: Send the code to your peer (or scan the QR code)
3. **Join the Room**: Other devices scan the QR code, open the link, or enter the code
4. **Send Files**: Drag and drop files (or click to select) and watch them transfer!

## 💾 Large Files

- The receiver needs free storage, and room for a second copy while **Save** writes it to Downloads.
- Browsers cap how much a website may store, often a share of the disk. Firefox's default cap is lower than other browsers'.
- Private/incognito windows and plain `http://` addresses cannot use disk storage well; files are then held in memory.

## 📶 Connection Notes

- The app warns you when a device appears to be on a different network. It compares connection addresses, so a VPN can trigger it, and it stays silent when it cannot tell.
- For the best speed, keep both devices close to a 5 GHz (or newer) Wi-Fi router and send to one device at a time.

- Keep the page open and in the foreground on phones. Phone browsers suspend background tabs; the app reconnects when you return.
- Devices on the same Wi-Fi or ordinary home networks connect directly. Some mobile carriers and office networks block direct connections and need a TURN server: add it to `ICE_SERVERS` in `app.js`.
- Anyone who sees a room in **Active Rooms** can join it and receive files shared afterwards. Check the device list before sending.

## 🛠️ Tech Stack

- **Frontend**: Vanilla JavaScript, HTML5, CSS3
- **Real-time Database**: Firebase Realtime Database (for signaling)
- **Peer Connection**: WebRTC (for direct file transfer)

## 📂 Project Structure

```
Root-Share/
├── index.html     # Main HTML file
├── app.js         # Core application logic
├── style.css      # Modern, responsive styling
├── store-worker.js # Streams received files to disk
├── .htaccess      # Apache configuration
├── screenshots/   # README images
└── README.md      # This file!
```

## 🌟 Screenshots

PC and phone, from opening the app to sharing in both directions:

![Animated demo of a PC and a phone connecting and sharing files](screenshots/demo.gif)

| Active Rooms | QR Connect |
|---|---|
| ![A room created on the phone appears on the PC](screenshots/active-rooms.png) | ![QR code shown on the phone](screenshots/connect-qr.png) |

![Live progress: files left, speed and time remaining](screenshots/progress.png)

![Files transferred between PC and phone](screenshots/pc-and-phone.png)

## 🤝 Contributing

Contributions are welcome! Feel free to open issues or submit pull requests!

## 📄 License

MIT License - see the [LICENSE](LICENSE) file for details

## 🙏 Acknowledgements

- WebRTC for peer-to-peer connectivity
- Firebase for real-time signaling
- You for using RootShare! 💙

---

<p align="center">Made with ⚡ by RootShare Team</p>
