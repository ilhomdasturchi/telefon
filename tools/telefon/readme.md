Phone icon on the left activity bar. Click it to speak a message or ring the local call API.

After an agent task ends, Telefon waits `idleSeconds`, then rings/announces **only if you are not busy in Cursor**.

Busy = Cursor focused with recent keyboard/mouse, **or** Cursor Speech has the microphone open.

| Where | What you do | Call? |
|-------|-------------|-------|
| Inside Cursor | Typing / clicking / chat | No |
| Inside Cursor | Cursor Speech (mic open) | No |
| Inside Cursor | Staring / idle, mic off | Yes |
| Outside Cursor | Anything | Yes |
