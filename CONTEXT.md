# LAN Translation Broadcast

A pair of browser UIs wrapping a MediaMTX server, used inside a single church building.
An interpreter speaks a live translation into one page; congregation members on the same
LAN hear it in another. Nothing leaves the building and nothing is remembered between
services.

## Language

### The audio

**Floor**:
The original, untranslated speech in the room — the preacher at the pulpit. The reference
signal every Channel lags behind. This project never carries the Floor; it is what
listeners hear acoustically with their own ears.

**The Floor is not a fixed language.** It varies service by service — Mandarin one week,
English or Cantonese another. A Channel therefore does not have a permanent relationship
to the Floor: in a week when the Floor is English, the `english` Channel simply is not
Live. Nothing in the system records or configures which language the Floor is; it is
known only to the people in the room.
_Avoid_: source audio, original, main feed

**On-Stage Translation**:
A translation delivered aloud in the room rather than carried by a Channel — a second
interpreter at the front, or the preacher switching languages. Like the Floor it reaches
people acoustically. **It is outside this project's scope**: the system neither carries it
nor knows it is happening, and nothing in configuration records which services have it.

It earns a name only because it draws the boundary of who this is for. A language group
that already has On-Stage Translation is not the target audience; **the target audience is
the language groups that have none.** A language covered by On-Stage Translation needs no
Live Channel that week, and a Channel sitting idle for that reason is not a fault.
_Avoid_: live interpretation (ambiguous — an Interpreter works live too), stage feed,
front translation

**Channel**:
One language's live audio stream, carrying an Interpreter's translation of the Floor.
Exactly one Interpreter publishes to a Channel at a time; many Listeners subscribe.
Six exist.

**A Channel is a language, not a stream URL.** One Channel may be carried by more than one
path on the server — the same translation encoded more than one way, because not every
device can decode every codec. Those are encodings of a single Channel, not separate
Channels. The Channel List names Channels and never encodings; a Listener chooses a
language and is never asked to choose a codec.
_Avoid_: stream, path, room, feed, station

**Live**:
The state of a Channel that currently has an Interpreter publishing to it. A Channel that
is not Live still exists as a name in configuration — it simply has no audio.

**Liveness is defined by the Interpreter, not by any encoding being ready.** A Channel is
Live the moment an Interpreter publishes, whether or not a given encoding has caught up or
is working at all. This makes "Live, but Listeners hear nothing" a nameable fault rather
than a contradiction — and it is why liveness is determined from the Interpreter's own
path rather than from whichever path a Listener happens to play.
_Avoid_: online, active, broadcasting, up

**Muted**:
A Live Channel whose Interpreter has silenced their own microphone without leaving. The
Interpreter still holds the Channel, so nobody else can take it, and Listeners attached to
it hear silence until the Interpreter unmutes. **Muted is a kind of Live, not its
opposite**: an Interpreter who connects early and waits muted for the service to start has
made the Channel Live from the moment they connected. The same word names the action:
an Interpreter mutes and unmutes.
_Avoid_: standby, ready, paused, off air, idle, on hold

### The people

**Interpreter**:
The person speaking a translation into a Channel. Publishes from a dedicated machine at
the sound desk, fed a line signal from the mixer. Signs in before going Live — the one
person in the system who is ever identified.
_Avoid_: broadcaster, publisher, speaker, host, translator

**Listener**:
A congregation member receiving a Channel on their own phone. Anonymous and never
identified, counted, or recorded — the system learns nothing about who is listening.
_Avoid_: viewer, subscriber, client, audience member, user

**Staff** (同工):
A church worker who runs the church's accounts and decides who may be an Interpreter.
Interpreting does not make someone Staff, but a Staff member may also interpret. Staff run the
church's Authentik, which decides who may sign in, and switch Interpreters to the fallback
password when that sign-in is unavailable. They are not needed during a normal service.
The system itself has no Staff role and no accounts of its own.
_Avoid_: Administrator, admin, coworker, operator

### The two pages

**Broadcast Page**:
The UI an Interpreter uses to choose an audio input device and go Live on a Channel.
Reachable only from the Interpreter's own machine.
_Avoid_: publisher page, admin, studio, sender

**Listen Page**:
The UI a Listener opens to pick a Channel and hear it. Reachable by anything on the LAN.
_Avoid_: player page, viewer, receiver, client page

**Channel List**:
The configuration naming which Channels exist and how each is labelled to Listeners. It
is authored by hand, not discovered from the server, and it is the only thing that decides
what a Listener can choose from.
_Avoid_: catalog, registry, directory, manifest
