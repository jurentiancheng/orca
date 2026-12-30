#!/usr/bin/env python3
# In-memory org.freedesktop.secrets service for an isolated Linux D-Bus session bus.
import sys
import time
import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

SERVICE_IFACE = 'org.freedesktop.Secret.Service'
COLL_IFACE = 'org.freedesktop.Secret.Collection'
ITEM_IFACE = 'org.freedesktop.Secret.Item'
SESS_IFACE = 'org.freedesktop.Secret.Session'
PROPS_IFACE = 'org.freedesktop.DBus.Properties'


class Session(dbus.service.Object):
    def __init__(self, bus, path):
        super().__init__(bus, path)
        self.path = path

    @dbus.service.method(SESS_IFACE, in_signature='', out_signature='')
    def Close(self):
        self.remove_from_connection()


class Item(dbus.service.Object):
    def __init__(self, bus, path, coll, label, attrs, secret_bytes, content_type):
        super().__init__(bus, path)
        self.path = path
        self.coll = coll
        self.label = str(label)
        self.attrs = {str(k): str(v) for k, v in attrs.items()}
        self.secret_bytes = bytes(secret_bytes)
        self.content_type = str(content_type or 'text/plain')
        self.created = dbus.UInt64(int(time.time()))
        self.modified = self.created

    def props_dict(self):
        return dbus.Dictionary({
            'Locked': dbus.Boolean(False),
            'Attributes': dbus.Dictionary(self.attrs, signature='ss'),
            'Label': dbus.String(self.label),
            'Created': self.created,
            'Modified': self.modified,
        }, signature='sv')

    @dbus.service.method(ITEM_IFACE, in_signature='', out_signature='o')
    def Delete(self):
        self.coll.remove_item(self.path)
        self.remove_from_connection()
        return dbus.ObjectPath('/')

    @dbus.service.method(ITEM_IFACE, in_signature='o', out_signature='(oayays)')
    def GetSecret(self, session):
        return (
            dbus.ObjectPath(session),
            dbus.ByteArray(b''),
            dbus.ByteArray(self.secret_bytes),
            dbus.String(self.content_type),
        )

    @dbus.service.method(ITEM_IFACE, in_signature='(oayays)', out_signature='')
    def SetSecret(self, secret):
        self.secret_bytes = bytes(secret[2])
        self.content_type = str(secret[3] or 'text/plain')
        self.modified = dbus.UInt64(int(time.time()))

    @dbus.service.method(PROPS_IFACE, in_signature='ss', out_signature='v')
    def Get(self, iface, prop):
        return self.props_dict()[prop]

    @dbus.service.method(PROPS_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, iface):
        return self.props_dict()

    @dbus.service.method(PROPS_IFACE, in_signature='ssv', out_signature='')
    def Set(self, iface, prop, val):
        if prop == 'Label':
            self.label = str(val)
        elif prop == 'Attributes':
            self.attrs = {str(k): str(v) for k, v in val.items()}
        self.modified = dbus.UInt64(int(time.time()))


class Collection(dbus.service.Object):
    def __init__(self, bus, path, label='Login'):
        super().__init__(bus, path)
        self.bus = bus
        self.path = path
        self.label = label
        self.items = {}
        self.seq = 0
        self.created = dbus.UInt64(int(time.time()))
        self.modified = self.created

    def props_dict(self):
        return dbus.Dictionary({
            'Items': dbus.Array([dbus.ObjectPath(p) for p in self.items.keys()], signature='o'),
            'Label': dbus.String(self.label),
            'Locked': dbus.Boolean(False),
            'Created': self.created,
            'Modified': self.modified,
        }, signature='sv')

    def remove_item(self, path):
        self.items.pop(path, None)
        self.modified = dbus.UInt64(int(time.time()))

    def match_items(self, attrs):
        want = {str(k): str(v) for k, v in attrs.items()}
        return [p for p, it in self.items.items() if all(it.attrs.get(k) == v for k, v in want.items())]

    @dbus.service.method(COLL_IFACE, in_signature='', out_signature='o')
    def Delete(self):
        return dbus.ObjectPath('/')

    @dbus.service.method(COLL_IFACE, in_signature='a{ss}', out_signature='ao')
    def SearchItems(self, attrs):
        return dbus.Array([dbus.ObjectPath(p) for p in self.match_items(attrs)], signature='o')

    @dbus.service.method(COLL_IFACE, in_signature='a{sv}(oayays)b', out_signature='oo')
    def CreateItem(self, properties, secret, replace):
        label = properties.get('org.freedesktop.Secret.Item.Label', 'item')
        attrs = properties.get('org.freedesktop.Secret.Item.Attributes', {})
        if replace:
            for existing in self.match_items(attrs):
                it = self.items[existing]
                it.label = str(label)
                it.attrs = {str(k): str(v) for k, v in attrs.items()}
                it.secret_bytes = bytes(secret[2])
                it.content_type = str(secret[3] or 'text/plain')
                it.modified = dbus.UInt64(int(time.time()))
                return (dbus.ObjectPath(existing), dbus.ObjectPath('/'))
        self.seq += 1
        ipath = f'/org/freedesktop/secrets/collection/login/{self.seq}'
        self.items[ipath] = Item(self.bus, ipath, self, label, attrs, secret[2], secret[3])
        self.modified = dbus.UInt64(int(time.time()))
        return (dbus.ObjectPath(ipath), dbus.ObjectPath('/'))

    @dbus.service.method(PROPS_IFACE, in_signature='ss', out_signature='v')
    def Get(self, iface, prop):
        return self.props_dict()[prop]

    @dbus.service.method(PROPS_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, iface):
        return self.props_dict()


class SecretService(dbus.service.Object):
    def __init__(self, bus):
        super().__init__(bus, '/org/freedesktop/secrets')
        self.bus = bus
        self.login = Collection(bus, '/org/freedesktop/secrets/collection/login', 'Login')
        self.alias = Collection(bus, '/org/freedesktop/secrets/aliases/default', 'Login')
        self.alias.items = self.login.items
        self.sessions = {}
        self.sseq = 0

    def props_dict(self):
        return dbus.Dictionary({
            'Collections': dbus.Array([dbus.ObjectPath('/org/freedesktop/secrets/collection/login')], signature='o'),
        }, signature='sv')

    @dbus.service.method(SERVICE_IFACE, in_signature='sv', out_signature='vo')
    def OpenSession(self, algorithm, inp):
        if str(algorithm) != 'plain':
            raise dbus.exceptions.DBusException('plain only', name='org.freedesktop.DBus.Error.NotSupported')
        self.sseq += 1
        spath = f'/org/freedesktop/secrets/session/s{self.sseq}'
        self.sessions[spath] = Session(self.bus, spath)
        return (dbus.String(''), dbus.ObjectPath(spath))

    @dbus.service.method(SERVICE_IFACE, in_signature='a{ss}', out_signature='aoao')
    def SearchItems(self, attrs):
        hits = [dbus.ObjectPath(p) for p in self.login.match_items(attrs)]
        return (dbus.Array(hits, signature='o'), dbus.Array([], signature='o'))

    @dbus.service.method(SERVICE_IFACE, in_signature='ao', out_signature='aoo')
    def Unlock(self, objects):
        return (dbus.Array([dbus.ObjectPath(p) for p in objects], signature='o'), dbus.ObjectPath('/'))

    @dbus.service.method(SERVICE_IFACE, in_signature='ao', out_signature='aoo')
    def Lock(self, objects):
        return (dbus.Array([], signature='o'), dbus.ObjectPath('/'))

    @dbus.service.method(SERVICE_IFACE, in_signature='aoo', out_signature='a{o(oayays)}')
    def GetSecrets(self, items, session):
        out = {}
        for p in items:
            it = self.login.items.get(str(p))
            if it:
                out[dbus.ObjectPath(p)] = it.GetSecret(session)
        return dbus.Dictionary(out, signature='o(oayays)')

    @dbus.service.method(SERVICE_IFACE, in_signature='s', out_signature='o')
    def ReadAlias(self, name):
        if name == 'default':
            return dbus.ObjectPath('/org/freedesktop/secrets/collection/login')
        return dbus.ObjectPath('/')

    @dbus.service.method(SERVICE_IFACE, in_signature='so', out_signature='')
    def SetAlias(self, name, coll):
        pass

    @dbus.service.method(SERVICE_IFACE, in_signature='a{sv}s', out_signature='oo')
    def CreateCollection(self, props, alias):
        return (dbus.ObjectPath('/org/freedesktop/secrets/collection/login'), dbus.ObjectPath('/'))

    @dbus.service.method(PROPS_IFACE, in_signature='ss', out_signature='v')
    def Get(self, iface, prop):
        return self.props_dict()[prop]

    @dbus.service.method(PROPS_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, iface):
        return self.props_dict()


dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
name = dbus.service.BusName('org.freedesktop.secrets', bus)
svc = SecretService(bus)
print('READY', flush=True)
GLib.MainLoop().run()
