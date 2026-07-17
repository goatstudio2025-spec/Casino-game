const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Игровая логика ----------
const slots = [
    { multiplier: 0, probability: 0.55, angle: 198 },
    { multiplier: 2, probability: 0.35, angle: 126 },
    { multiplier: 3, probability: 0.08, angle: 28.8 },
    { multiplier: 10, probability: 0.02, angle: 7.2 }
];
let cumulative = 0;
const slotAngles = slots.map(s => {
    const start = cumulative;
    cumulative += s.angle;
    return { ...s, startAngle: start, endAngle: cumulative };
});

function spinWheel() {
    const totalAngle = Math.floor(Math.random() * (10000 - 1000 + 1)) + 1000;
    const finalAngle = totalAngle % 360;
    for (let slot of slotAngles) {
        if (finalAngle >= slot.startAngle && finalAngle < slot.endAngle) {
            return { multiplier: slot.multiplier, totalAngle };
        }
    }
    return { multiplier: 0, totalAngle };
}

function changeBtcPrice(current) {
    const r = Math.random();
    let change = 0;
    if (r < 0.55) change = 1.0;
    else if (r < 0.60) change = 2.0;
    else change = -0.55;
    let newPrice = Math.round(current * (1 + change));
    return Math.max(1, newPrice);
}

// ---------- Хранилище комнат ----------
const rooms = {};

// Функция переключения хода (также проверяет банкротство)
function nextTurn(roomId) {
    const room = rooms[roomId];
    if (!room) return;

    // Проверяем, есть ли активные игроки с деньгами > 0
    const activePlayers = room.players.filter(pid => room[pid].money > 0);
    if (activePlayers.length === 0) {
        // Все обанкротились – удаляем комнату
        delete rooms[roomId];
        return;
    }

    // Обновляем список игроков (удаляем тех, у кого 0)
    const toRemove = room.players.filter(pid => room[pid].money <= 0);
    for (let pid of toRemove) {
        const idx = room.players.indexOf(pid);
        if (idx !== -1) room.players.splice(idx, 1);
        room.turnOrder = room.turnOrder.filter(id => id !== pid);
        delete room.turnStatus[pid];
        delete room.playerSockets[pid];
        delete room.playerNames[pid];
        delete room[pid];
        delete room.btcPurchases[pid];
    }

    // Если игроков не осталось – удаляем комнату
    if (room.players.length === 0) {
        delete rooms[roomId];
        return;
    }

    // Ищем следующего игрока со статусом 'waiting'
    let nextIdx = -1;
    for (let i = 0; i < room.turnOrder.length; i++) {
        const pid = room.turnOrder[i];
        if (room.turnStatus[pid] === 'waiting') {
            nextIdx = i;
            break;
        }
    }

    if (nextIdx !== -1) {
        const nextPid = room.turnOrder[nextIdx];
        room.turnStatus[nextPid] = 'active';
        room.currentTurnIndex = nextIdx;
    } else {
        // Все игроки сделали ход – завершаем раунд
        room.btcPrice = changeBtcPrice(room.btcPrice);

        for (let pid of room.players) {
            const purchases = room.btcPurchases[pid] || [];
            const toRemovePurchases = [];
            for (let i = 0; i < purchases.length; i++) {
                const p = purchases[i];
                p.remaining -= 1;
                if (p.remaining <= 0) {
                    const player = room[pid];
                    const revenue = p.amount * room.btcPrice;
                    player.money += revenue;
                    player.btc -= p.amount;
                    toRemovePurchases.push(i);
                }
            }
            for (let i = toRemovePurchases.length - 1; i >= 0; i--) {
                purchases.splice(toRemovePurchases[i], 1);
            }
        }

        // Сброс статусов
        for (let pid of room.players) {
            room.turnStatus[pid] = 'waiting';
        }
        // Первый игрок становится активным
        if (room.players.length > 0) {
            const firstPid = room.turnOrder[0];
            room.turnStatus[firstPid] = 'active';
            room.currentTurnIndex = 0;
        }
        room.round += 1;
    }

    broadcastRoom(roomId);
}

function broadcastRoom(roomId) {
    const room = rooms[roomId];
    if (!room) return;

    let activePlayerId = null;
    for (let pid of room.players) {
        if (room.turnStatus[pid] === 'active') {
            activePlayerId = pid;
            break;
        }
    }

    const state = {
        type: 'stateUpdate',
        players: room.players.map(id => ({
            id,
            name: room.playerNames[id],
            money: room[id].money,
            btc: room[id].btc,
            status: room.turnStatus[id]
        })),
        activePlayerId: activePlayerId,
        btcPrice: room.btcPrice,
        round: room.round,
        purchases: room.players.reduce((acc, id) => {
            acc[id] = room.btcPurchases[id] || [];
            return acc;
        }, {})
    };
    for (let pid of room.players) {
        const ws = room.playerSockets[pid];
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(state));
        }
    }
}

// ---------- WebSocket ----------
wss.on('connection', (ws) => {
    let playerId = null;
    let roomId = null;

    ws.on('message', (msg) => {
        const data = JSON.parse(msg);
        const { type } = data;

        if (type === 'join') {
            const { name, roomCode } = data;
            let room = rooms[roomCode];
            if (!room) {
                room = {
                    players: [],
                    turnOrder: [],
                    turnStatus: {},
                    currentTurnIndex: 0,
                    btcPrice: 100,       // уменьшено в 10 раз
                    round: 0,
                    playerSockets: {},
                    playerNames: {},
                    btcPurchases: {}
                };
                rooms[roomCode] = room;
            }
            if (room.players.length >= 5) {
                ws.send(JSON.stringify({ type: 'error', message: 'Комната полна' }));
                return;
            }
            playerId = Math.random().toString(36).substring(2, 10);
            room.players.push(playerId);
            room.turnOrder.push(playerId);
            room.turnStatus[playerId] = 'waiting';
            room.playerSockets[playerId] = ws;
            room.playerNames[playerId] = name;
            room.btcPurchases[playerId] = [];
            room[playerId] = { money: 100, btc: 0 }; // начальные деньги 100

            if (room.players.length === 1) {
                room.turnStatus[playerId] = 'active';
                room.currentTurnIndex = 0;
            }

            ws.send(JSON.stringify({
                type: 'joined',
                playerId,
                roomCode,
                players: room.players.map(id => ({ id, name: room.playerNames[id] }))
            }));
            broadcastRoom(roomCode);
            roomId = roomCode;
        }

        if (type === 'spin') {
            const { betAmount } = data;
            if (!roomId || !playerId) return;
            const room = rooms[roomId];
            if (!room) return;

            if (room.turnStatus[playerId] !== 'active') {
                ws.send(JSON.stringify({ type: 'error', message: 'Сейчас не ваш ход' }));
                return;
            }

            const player = room[playerId];
            if (player.money < betAmount || betAmount <= 0) {
                ws.send(JSON.stringify({ type: 'error', message: 'Неверная ставка' }));
                return;
            }

            const result = spinWheel();
            const win = Math.floor(betAmount * result.multiplier);
            player.money = player.money - betAmount + win;
            room.turnStatus[playerId] = 'done';

            ws.send(JSON.stringify({
                type: 'spinResult',
                multiplier: result.multiplier,
                winAmount: win,
                totalAngle: result.totalAngle
            }));

            // Если после хода у игрока 0 денег – он выбывает при следующем переключении
            nextTurn(roomId);
        }

        if (type === 'buyBtc') {
            const { amount, sellAfter } = data;
            if (!roomId || !playerId) return;
            const room = rooms[roomId];
            if (!room) return;
            const player = room[playerId];
            const cost = amount * room.btcPrice;
            if (player.money < cost) {
                ws.send(JSON.stringify({ type: 'error', message: 'Недостаточно денег' }));
                return;
            }
            if (!Number.isInteger(amount) || amount < 1 || ![1,2,3].includes(sellAfter)) {
                ws.send(JSON.stringify({ type: 'error', message: 'Некорректные данные' }));
                return;
            }
            player.money -= cost;
            player.btc += amount;
            room.btcPurchases[playerId].push({
                amount,
                price: room.btcPrice,
                remaining: sellAfter
            });
            broadcastRoom(roomId);
        }
    });

    ws.on('close', () => {
        if (roomId && playerId) {
            const room = rooms[roomId];
            if (room) {
                const idx = room.players.indexOf(playerId);
                if (idx !== -1) {
                    room.players.splice(idx, 1);
                    room.turnOrder = room.turnOrder.filter(id => id !== playerId);
                    delete room.turnStatus[playerId];
                    delete room.playerSockets[playerId];
                    delete room.playerNames[playerId];
                    delete room[playerId];
                    delete room.btcPurchases[playerId];
                    if (room.players.length > 0) {
                        nextTurn(roomId);
                    } else {
                        delete rooms[roomId];
                    }
                }
            }
        }
    });
});

const PORT = process.env.PORT || 8080;
server.listen(PORT, () => console.log(`Сервер запущен на порту ${PORT}`));