const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const TOTAL_LAPS = 1;
const CARS = ['diablo', 'transam', 'supra'];
const MAX_SPEED = 90;      // metres per second, a bit above the fastest car
const MAX_JUMP = 60;      // furthest a car can plausibly move between two updates
const rooms = {}; // code -> room

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += letters[Math.floor(Math.random() * letters.length)];
  } while (rooms[code]);
  return code;
}

function newRoom(code, hostId) {
  return {
    code: code,
    hostId: hostId,
    players: {},
    state: 'waiting', // waiting, countdown, racing
    finishOrder: [],
    timer: null,
    finishTimer: null,
    resetTimer: null,
    startedAt: 0
  };
}

function startCountdown(room) {
  if (room.state !== 'waiting') return;
  room.state = 'countdown';
  room.finishOrder = [];
  let n = 5;
  io.to(room.code).emit('countdown', n);
  room.timer = setInterval(() => {
    n--;
    if (n > 0) {
      io.to(room.code).emit('countdown', n);
    } else {
      clearInterval(room.timer);
      room.state = 'racing';
      room.startedAt = Date.now();
      io.to(room.code).emit('go');
    }
  }, 1000);
}

function clearRoomTimers(room) {
  clearInterval(room.timer);
  clearTimeout(room.finishTimer);
  clearTimeout(room.resetTimer);
  room.timer = null; room.finishTimer = null; room.resetTimer = null;
}

function resetRace(room) {
  clearRoomTimers(room);
  room.state = 'waiting';
  room.finishOrder = [];
  let i = 0;
  for (const id in room.players) {
    room.players[id].laps = 0;
    room.players[id].finished = false;
    room.players[id].laps = 0;
    room.players[id].lastT = 0;
    room.players[id].slot = i++;
  }
  io.to(room.code).emit('reset', room.players);
}

io.on('connection', (socket) => {
  let myRoom = null;

  socket.emit('hello', { id: socket.id, totalLaps: TOTAL_LAPS });

  function enter(room, info) {
    myRoom = room;
    socket.join(room.code);
    room.players[socket.id] = {
      id: socket.id,
      name: String(info.name || 'Driver').slice(0, 12),
      car: CARS.includes(info.car) ? info.car : 'diablo',
      color: String(info.color || '#e63946').slice(0, 9),
      driver: Number(info.driver) || 0,
      x: 0, z: 0, angle: 0, speed: 0,
      laps: 0, finished: false, lastT: 0,
      slot: Object.keys(room.players).length
    };
    socket.emit('joined', {
      code: room.code,
      isHost: room.hostId === socket.id,
      players: room.players,
      state: room.state
    });
    socket.to(room.code).emit('playerJoined', room.players[socket.id]);
  }

  socket.on('hostRoom', (info) => {
    if (myRoom) return;
    const code = makeCode();
    rooms[code] = newRoom(code, socket.id);
    enter(rooms[code], info);
  });

  socket.on('joinRoom', (info) => {
    if (myRoom) return;
    const code = String(info.code || '').toUpperCase().trim();
    const room = rooms[code];
    if (!room) { socket.emit('joinError', 'No room with that code.'); return; }
    if (room.state !== 'waiting') { socket.emit('joinError', 'That race already started. Try again in a moment.'); return; }
    if (Object.keys(room.players).length >= 8) { socket.emit('joinError', 'That room is full.'); return; }
    enter(room, info);
  });

  socket.on('startRace', () => {
    if (myRoom && myRoom.hostId === socket.id) startCountdown(myRoom);
  });

  socket.on('update', (d) => {
    if (!myRoom || !d) return;
    const p = myRoom.players[socket.id];
    if (!p) return;
    const x = Number(d.x), z = Number(d.z), angle = Number(d.angle), speed = Number(d.speed), laps = Number(d.laps);
    if (![x, z, angle, speed, laps].every(Number.isFinite)) return;
    if (Math.abs(x) > 10000 || Math.abs(z) > 10000) return;
    const now = Date.now();
    // Only accept moves that a car could really make since the last update
    if (p.lastT) {
      const dt = Math.max(0.02, (now - p.lastT) / 1000);
      const dist = Math.hypot(x - p.x, z - p.z);
      if (dist > Math.max(MAX_JUMP, MAX_SPEED * dt * 2) && myRoom.state === 'racing') { p.lastT = now; return; }
    }
    p.lastT = now;
    p.x = x; p.z = z; p.angle = angle;
    p.speed = Math.max(-30, Math.min(MAX_SPEED, speed));
    // Laps can only go up by one at a time, and never go down
    if (myRoom.state === 'racing' && laps === p.laps + 1 && laps <= TOTAL_LAPS) p.laps = laps;
  });

  socket.on('finished', () => {
    if (!myRoom) return;
    const room = myRoom;
    const p = room.players[socket.id];
    if (!p || p.finished || room.state !== 'racing') return;
    // Must really have done every lap, and not faster than the track allows
    if (p.laps < TOTAL_LAPS) return;
    if (Date.now() - room.startedAt < 100000) return;
    p.finished = true;
    room.finishOrder.push({ id: p.id, name: p.name });
    io.to(room.code).emit('finishBoard', room.finishOrder);
    const allDone = Object.values(room.players).every(q => q.finished);
    if (allDone) {
      clearTimeout(room.finishTimer);
      clearTimeout(room.resetTimer);
      room.resetTimer = setTimeout(() => { if (rooms[room.code]) resetRace(room); }, 8000);
    } else if (room.finishOrder.length === 1) {
      room.finishTimer = setTimeout(() => { if (rooms[room.code] && room.state === 'racing') resetRace(room); }, 60000);
    }
  });

  socket.on('disconnect', () => {
    if (!myRoom) return;
    const room = myRoom;
    delete room.players[socket.id];
    io.to(room.code).emit('playerLeft', socket.id);
    const ids = Object.keys(room.players);
    if (ids.length === 0) {
      clearRoomTimers(room);
      delete rooms[room.code];
    } else if (room.hostId === socket.id) {
      room.hostId = ids[0];
      io.to(ids[0]).emit('youAreHost');
    }
    if (ids.length > 0 && room.state === 'racing' && room.finishOrder.length > 0 &&
        ids.every(id => room.players[id].finished)) {
      clearTimeout(room.finishTimer);
      clearTimeout(room.resetTimer);
      room.resetTimer = setTimeout(() => { if (rooms[room.code]) resetRace(room); }, 8000);
    }
  });
});

setInterval(() => {
  for (const code in rooms) {
    io.to(code).emit('state', rooms[code].players);
  }
}, 50);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});
