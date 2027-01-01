import { io, Socket } from "socket.io-client";
import { log, logError, logEvent } from "./logger";
import { echoAnswer } from "./echo";
import { secrets } from "./secrets";
import { ROOM_DESCRIPTION } from "./constants";

const BC_SERVER = "https://bondage-club-server.herokuapp.com/";
const HEARTBEAT_TIMEOUT = 3 * 60 * 1000; // 3 minutes without ServerInfo = assume void

export class BCConnection {
    private socket: Socket;
    private playerNumber: number = 0;
    private friendList: number[] = [];
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private onReconnectCallback: (() => void) | null = null;
    private reconnecting: boolean = false;

    constructor() {
        this.socket = io(BC_SERVER, {
            transports: ["websocket"],
            extraHeaders: {
                "Origin": "https://bondageprojects.elementfx.com"
            },
            reconnection: true,
            reconnectionDelay: 5000,
            reconnectionDelayMax: 30000,
            reconnectionAttempts: Infinity,
        });
    }

    public connect(): Promise<void> {
        return new Promise((resolve, reject) => {

            this.socket.on("connect", () => {
                if (this.reconnecting) {
                    log("Reconnected to server. Logging back in...");
                } else {
                    log("Socket connected. Logging in...");
                }
                this.socket.emit("AccountLogin", {
                    AccountName: secrets.username,
                    Password: secrets.password,
                });
            });

            this.socket.on("LoginResponse", (data: any) => {
                if (typeof data === "string") {
                    logError(`Login failed: ${data}`);
                    if (!this.isReconnecting) reject(new Error(data));
                    return;
                }
                this.playerNumber = data.MemberNumber;
                this.friendList = Array.isArray(data.FriendList) ? data.FriendList.slice() : [];
                log(`Friend list loaded: ${this.friendList.length} entries.`);

                this.socket.emit("AccountUpdate", {
                    Inventory:      data.Inventory      ?? [],
                    OnlineSettings: data.OnlineSettings ?? {}
                });
                this.socket.emit("AccountUpdate", { Game: data.Game ?? {} });
                this.socket.emit("AccountUpdate", { AssetFamily: "Female3DCG" });

                if (this.reconnecting) {
                    log(`Re-logged in as #${this.playerNumber}. Rejoining room...`);
                    this.joinRoom();
                    if (this.onReconnectCallback) this.onReconnectCallback();
                    this.reconnecting = false;
                } else {
                    log(`Logged in successfully! Member #${this.playerNumber}`);
                    log("Initialization sequence sent.");
                    resolve();
                }

                this.resetHeartbeat();
            });

            this.socket.on("ServerInfo", () => {
                this.resetHeartbeat();
            });

            this.socket.on("ChatRoomCreateResponse", (data: any) => {
                if (data === "ChatRoomCreated") {
                    log("Room created successfully!");
                } else if (data === "RoomAlreadyExist") {
                    log("Room already exists, joining instead...");
                    this.socket.emit("ChatRoomJoin", { Name: secrets.roomName });
                } else {
                    logError(`Room creation failed: ${JSON.stringify(data)}`);
                }
            });

            this.socket.on("ChatRoomJoinResponse", (data: any) => {
                if (data === "JoinedRoom" || data === "ok") {
                    log("Joined existing room successfully!");
                } else {
                    logError(`Failed to join room: ${JSON.stringify(data)}`);
                }
            });

            this.socket.on("connect_error", (err: any) => {
                logError(`Connection error: ${err.message}`);
                if (!this.isReconnecting) reject(err);
            });

            this.socket.on("disconnect", (reason: string) => {
                log(`Disconnected: ${reason}`);
                this.reconnecting = true;
                this.clearHeartbeat();
                if (reason === "io server disconnect") {
                    // Server forced disconnect — manually reconnect
                    this.socket.connect();
                }
                // All other reasons: Socket.IO auto-reconnects
            });

        });
    }

    private resetHeartbeat(): void {
        this.clearHeartbeat();
        this.heartbeatTimer = setTimeout(() => {
            logError("No ServerInfo received in 3 minutes — possible void. Forcing reconnect...");
            this.reconnecting = true;
            this.socket.disconnect();
            this.socket.connect();
        }, HEARTBEAT_TIMEOUT);
    }

    private clearHeartbeat(): void {
        if (this.heartbeatTimer) {
            clearTimeout(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    public onReconnect(callback: () => void): void {
        this.onReconnectCallback = callback;
    }

    // True while the socket is disconnected and Socket.IO is attempting to
    // reconnect (between a "disconnect" event and the next "connect").
    public isReconnecting(): boolean {
        return this.reconnecting;
    }

    // Fires once the next time the socket reconnects. Used to defer retries
    // that would otherwise be dropped while the connection is down.
    public onceConnected(callback: () => void): void {
        this.socket.once("connect", callback);
    }

    private roomConfig(): Record<string, unknown> {
        return {
            Name: secrets.roomName,
            Description: ROOM_DESCRIPTION,
            Background: "NightClub",
            Space: "X",
            Game: "",
            Admin: [this.playerNumber, ...secrets.adminMemberNumbers],
            Ban: [],
            Limit: 10,
            BlockCategory: [],
            Language: "EN",
            Visibility: ["All"],
            Access: ["All"],
        };
    }

    public joinRoom(): void {
        log(`Creating room: ${secrets.roomName}`);
        this.socket.emit("ChatRoomCreate", this.roomConfig());
    }

    public makeRoomPublic(): void {
        this.socket.emit("ChatRoomAdmin", {
            // MUST NOT be our own MemberNumber. The server's ChatRoomAdmin
            // handler early-returns on
            //   Acc.MemberNumber == data.MemberNumber && Action != Swap/MoveLeft/MoveRight
            // so sending our own number makes an "Update" vanish silently —
            // no error, no ChatRoomUpdateResponse, nothing. The real client
            // sends Player.ID here, which is 0 for the local player; this
            // field is only meaningful for member-targeted actions like
            // Kick/Ban/Promote. Confirmed live 2026-08-22.
            MemberNumber: 0,
            Action: "Update",
            Room: this.roomConfig(),
        });
    }

    public sendChat(message: string): void {
        this.socket.emit("ChatRoomChat", {
            Type: "Chat",
            Content: message,
            Dictionary: [],
        });
    }

    public whisper(targetNumber: number, message: string): void {
        this.socket.emit("ChatRoomChat", {
            Type: "Whisper",
            Content: message,
            Target: targetNumber,
            Dictionary: [],
        });
    }

    public applyItem(targetNumber: number, group: string, name: string, color: string | string[], property: any): void {
        this.socket.emit("ChatRoomCharacterItemUpdate", {
            Target: targetNumber,
            Group: group,
            Name: name,
            Color: color,
            // The item's total tightness (BC's item.Difficulty), not a bonus on
            // top of the asset's own. It used to be 2, below most items' base
            // (armbinder 10, ball gag 4), so everything went on loose. 50
            // matches SlaveParking: firm enough that a struggle won't slip it.
            Difficulty: 50,
            Property: property
        });
    }

    public moveLeft(): void {
        this.socket.emit("ChatRoomAdmin", {
            MemberNumber: this.playerNumber,
            Action: "MoveLeft",
        });
    }

    /** So their game lets the bot take Echo's things off. */
    public tellEcho(targetNumber: number): void {
        this.socket.emit("ChatRoomChat", echoAnswer(targetNumber));
    }

    public removeItem(targetNumber: number, group: string): void {
        this.socket.emit("ChatRoomCharacterItemUpdate", {
            Target: targetNumber,
            Group: group,
            Name: null,
            Color: null,
            Difficulty: 0,
            Property: {}
        });
    }

    public listenAll(): void {
        const events = [
            "ChatRoomSync",
            "ChatRoomSyncMemberJoin",
            "ChatRoomSyncMemberLeave",
            "ChatRoomMessage",
            "ChatRoomSyncItem",
            "ChatRoomSyncSingle",
            "AccountBeep",
            "AccountQueryResult",
        ];
        events.forEach(event => {
            this.socket.on(event, (data: any) => {
                logEvent(event, data);
            });
        });
    }

    public onMessage(handler: (data: any) => void): void {
        this.socket.on("ChatRoomMessage", handler);
    }

    public onRoomSync(handler: (data: any) => void): void {
        this.socket.on("ChatRoomSync", handler);
    }

    public onItemChange(handler: (data: any) => void): void {
        this.socket.on("ChatRoomSyncItem", handler);
    }

    public onSyncSingle(handler: (data: any) => void): void {
        this.socket.on("ChatRoomSyncSingle", handler);
    }

    public onMemberJoin(handler: (data: any) => void): void {
        this.socket.on("ChatRoomSyncMemberJoin", handler);
    }

    public onMemberLeave(handler: (data: any) => void): void {
        this.socket.on("ChatRoomSyncMemberLeave", handler);
    }

    public getMemberNumber(): number {
        return this.playerNumber;
    }

    public isFriend(memberNumber: number): boolean {
        return this.friendList.includes(memberNumber);
    }

    public getFriendCount(): number {
        return this.friendList.length;
    }

    // BC's friend list is mutual-gated: a player only sees the bot — and the
    // room name and headcount alongside it — if the bot lists them back. The
    // server takes FriendList as a whole-array replace, so the full list goes
    // out every time. It is persisted server-side and returned on next login.
    public addFriend(memberNumber: number): boolean {
        if (!memberNumber || this.friendList.includes(memberNumber)) return false;
        this.friendList.push(memberNumber);
        this.socket.emit("AccountUpdate", { FriendList: this.friendList });
        log(`Friended #${memberNumber} (${this.friendList.length} total).`);
        return true;
    }

    public removeFriend(memberNumber: number): boolean {
        const index = this.friendList.indexOf(memberNumber);
        if (index < 0) return false;
        this.friendList.splice(index, 1);
        this.socket.emit("AccountUpdate", { FriendList: this.friendList });
        log(`Unfriended #${memberNumber} (${this.friendList.length} total).`);
        return true;
    }

    // Sends a beep (optionally carrying a text message) to a member. BC
    // delivers it wherever the target is, so it's the only way to reach
    // someone who isn't in the room — but it only lands if they're ONLINE.
    // Treat every beep as best-effort: never make correctness depend on one
    // arriving. Same emit shape as SlaveParking and WinnersDice.
    public beep(memberNumber: number, message?: string): void {
        this.socket.emit("AccountBeep", {
            MemberNumber: memberNumber,
            BeepType: "",
            Message: message ?? "",
        });
        log(`Beeped #${memberNumber}${message ? `: "${message}"` : ""}.`);
    }

    // Incoming beeps (including replies to a beep we sent). listenAll already
    // logs the raw event; this lets game logic act on it too.
    public onAccountBeep(handler: (data: any) => void): void {
        this.socket.on("AccountBeep", handler);
    }

    // Asks BC which of this account's friends are online right now. There is
    // no passive presence push — you ask, and the server answers with a single
    // AccountQueryResult carrying { Query: "OnlineFriends", Result: [...] },
    // one entry per online friend with MemberNumber, MemberName and the room
    // they're in. Friendship must be mutual for a player to show up here.
    //
    // Resolves with the Result array, or [] on timeout — callers can't tell a
    // timeout from "nobody is online", and deliberately don't need to: both
    // mean "there is nobody to beep right now".
    public queryOnlineFriends(timeoutMs = 8000): Promise<any[]> {
        return new Promise((resolve) => {
            let done = false;
            const finish = (result: any[]) => {
                if (done) return;
                done = true;
                this.socket.off("AccountQueryResult", handler);
                clearTimeout(timer);
                resolve(result);
            };
            const handler = (data: any) => {
                if (data?.Query !== "OnlineFriends") return;
                finish(Array.isArray(data.Result) ? data.Result : []);
            };
            const timer = setTimeout(() => finish([]), timeoutMs);
            this.socket.on("AccountQueryResult", handler);
            this.socket.emit("AccountQuery", { Query: "OnlineFriends" });
        });
    }
}
