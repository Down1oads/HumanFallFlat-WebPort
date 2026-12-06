using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using UnityEngine;

namespace Multiplayer
{
    // Keeps the original game's local-player path without a native Steam transport.
    public sealed class NetTransportWebLocal : NetTransport
    {
        const string Unavailable = "Room connections are available in the WebGL build.";
        static readonly object Peer = new object();
        static readonly string PlayerId = "web-" + Guid.NewGuid().ToString("N");
        OnStartHostDelegate onHost;
        OnJoinGameDelegate onJoin;
        bool hosting, connected, announced, reopen;

#if UNITY_WEBGL && !UNITY_EDITOR
        [DllImport("__Internal")] static extern int WebRoomSupported();
        [DllImport("__Internal")] static extern int WebRoomOpen(string code);
        [DllImport("__Internal")] static extern void WebRoomClose();
        [DllImport("__Internal")] static extern int WebRoomPeek();
        [DllImport("__Internal")] static extern int WebRoomSize();
        [DllImport("__Internal")] static extern void WebRoomRead([Out] byte[] destination, int capacity);
        [DllImport("__Internal")] static extern int WebRoomSend(int reliable, byte[] packet, int length);
#endif
        public static bool Available
        {
            get
            {
#if UNITY_WEBGL && !UNITY_EDITOR
                return WebRoomSupported() != 0;
#else
                return false;
#endif
            }
        }

        public string RoomCode { get; private set; }
        public bool PeerConnected => connected && announced;
        public static bool IsRoomCode(string code)
        {
            if (code == null || code.Length != 6) return false;
            foreach (char character in code)
                if (character < '0' || character > '9') return false;
            return true;
        }

        public override string userId => "1";
        public override string getUserId(int localPlayerIndex) => hosting || connected ? PlayerId + "-" + localPlayerIndex : (localPlayerIndex + 1).ToString(System.Globalization.CultureInfo.InvariantCulture);
        public override string GetMyName() => "Player";
        public override void Init() { }
        public override void SendReliable(NetHost host, byte[] data, int len) => Send(host, data, len, true);
        public override void SendUnreliable(NetHost host, byte[] data, int len) => Send(host, data, len, false);

        void Send(NetHost host, byte[] data, int length, bool reliable)
        {
#if UNITY_WEBGL && !UNITY_EDITOR
            if (connected && host != null && ReferenceEquals(host.connection, Peer)) WebRoomSend(reliable ? 1 : 0, data, length);
#endif
        }

        public override void StartServer(OnStartHostDelegate callback, object sessionArgs = null)
        {
#if UNITY_WEBGL && !UNITY_EDITOR
            reopen = false;
            if (Available && WebRoomOpen("") != 0)
            {
                hosting = true;
                onHost = callback;
                return;
            }
#endif
            callback?.Invoke(Unavailable);
        }

        public override void JoinGame(object serverAddress, OnJoinGameDelegate callback)
        {
            var code = serverAddress as string;
#if UNITY_WEBGL && !UNITY_EDITOR
            if (Available && IsRoomCode(code) && WebRoomOpen(code) != 0)
            {
                onJoin = callback;
                return;
            }
#endif
            callback?.Invoke(null, IsRoomCode(code) ? Unavailable : "Enter the six-digit room code.");
        }

        public override void StopServer() => Close();
        public override void StartThread() { }
        public override void StopThread() { }
        public override void LeaveGame() => Close();

        void Close()
        {
#if UNITY_WEBGL && !UNITY_EDITOR
            WebRoomClose();
#endif
            hosting = connected = announced = reopen = false;
            onHost = null;
            onJoin = null;
            RoomCode = null;
        }

        public override void OnUpdate()
        {
#if UNITY_WEBGL && !UNITY_EDITOR
            // A room takes one guest. Once that guest is gone, open a fresh room (with a new code) as soon as the host is in the lobby.
            if (reopen && App.state == AppSate.ServerLobby)
            {
                reopen = false;
                if (WebRoomOpen("") != 0) hosting = true;
            }
            if (hosting && connected && !announced && App.state == AppSate.ServerLobby)
            {
                announced = true;
                RoomCode = null;
                NetGame.instance.OnConnect(Peer);
            }
            for (int count = 0; count < 48; count++)
            {
                int kind = WebRoomPeek();
                if (kind == 0) break;
                int size = WebRoomSize();
                if (kind == 4)
                {
                    int tier = NetStream.CalculateTierForSize(size);
                    byte[] data = NetStream.AllocateBuffer(tier);
                    WebRoomRead(data, data.Length);
                    Array.Clear(data, size, data.Length - size);
                    try
                    {
                        if (connected) NetGame.instance.OnData(Peer, data, tier, size);
                    }
                    catch (Exception error)
                    {
                        Debug.LogException(error);
                        Lost("Could not read the room packet.");
                    }
                    finally { NetStream.ReleaseBuffer(tier, data); }
                    continue;
                }
                byte[] message = new byte[Math.Max(size, 1)];
                WebRoomRead(message, message.Length);
                if (kind == 1)
                {
                    RoomCode = Encoding.UTF8.GetString(message, 0, size);
                    var callback = onHost;
                    onHost = null;
                    callback?.Invoke(null);
                }
                else if (kind == 2)
                {
                    connected = true;
                    if (!hosting) announced = true;
                }
                else if (kind == 3) Lost(Encoding.UTF8.GetString(message, 0, size));
            }
#endif
        }

        void Lost(string reason)
        {
            var host = onHost;
            var join = onJoin;
            bool wasHost = hosting, hadPeer = announced, hadLink = connected;
            Close();
            if (host != null) host(reason);
            else if (!wasHost && App.state == AppSate.ClientJoin)
            {
                NetGame.instance.LeaveGame();
                join?.Invoke(null, reason);
            }
            else if (hadPeer) NetGame.instance.OnDisconnect(Peer);
            // only after a link that really connected, so a missing signaling server cannot cause a retry loop
            if (wasHost && hadLink) reopen = true;
        }
        public override bool ConnectionEquals(object connection, NetHost host) => host != null && object.Equals(connection, host.connection);
        public override bool SupportsLobbyListings() => false;
        public override void ListLobbies(Action<List<ILobbyEntry>> callback) => callback?.Invoke(new List<ILobbyEntry>());
    }
}
