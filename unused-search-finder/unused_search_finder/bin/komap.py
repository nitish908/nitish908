#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""| komap  - Knowledge Object Mapper (generating command)

  | komap view=edges|nodes|searches|orphans|broken|impact  [types=a,b] [app=x] [obj=pattern]
          [direction=usedby|uses|both] [depth=1..10]
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from splunklib.searchcommands import Configuration, GeneratingCommand, Option, dispatch, validators  # noqa: E402

import uks_core as K  # noqa: E402
import uks_rest  # noqa: E402

ALL_TYPES = K.KINDS


def _b(v):
    return 1 if v else 0


@Configuration()
class KoMapCommand(GeneratingCommand):
    """Maps how saved searches, dashboards, macros, lookups, eventtypes and data models reference each other."""
    view = Option(doc='edges|nodes|searches|orphans|broken|impact', default='edges',
                  validate=validators.Set('edges', 'nodes', 'searches', 'orphans', 'broken', 'impact'))
    types = Option(doc='comma list of object types to include (default all)', default='')
    app = Option(doc='only objects in this app', default='')
    obj = Option(doc='object name (wildcards ok); required for view=impact', default='')
    direction = Option(doc='impact direction', default='usedby', validate=validators.Set('usedby', 'uses', 'both'))
    depth = Option(doc='impact depth', default=3, validate=validators.Integer(minimum=1, maximum=10))

    # ---- helpers
    def _type_filter(self):
        wanted = [t.strip() for t in K.unquote_arg(self.types).split(',') if t.strip()]
        bad = [t for t in wanted if t not in ALL_TYPES]
        if bad:
            raise ValueError('unknown type(s) %s; valid: %s' % (', '.join(bad), ', '.join(ALL_TYPES)))
        return set(wanted) or set(ALL_TYPES)

    def _in_scope(self, node, tf):
        return node.type in tf and (not self.app or node.app == K.unquote_arg(self.app))

    @staticmethod
    def _tag(key):
        return '%s:%s' % (key[0], key[2])

    # ---- generate
    def generate(self):
        graph, warnings = uks_rest.load_graph(self.service)
        for w in warnings:
            self.write_warning(K.safe_msg(w))
        tf = self._type_filter()
        view = self.view
        if view == 'edges':
            return self._edges(graph, tf, broken_only=False)
        if view == 'broken':
            return self._edges(graph, tf, broken_only=True)
        if view == 'nodes':
            return self._nodes(graph, tf, orphans_only=False)
        if view == 'orphans':
            return self._nodes(graph, tf - {'savedsearch', 'dashboard'} if not K.unquote_arg(self.types) else tf, orphans_only=True)
        if view == 'searches':
            return self._searches(graph)
        return self._impact(graph, tf)

    def _edges(self, g, tf, broken_only):
        for e in g.edges:
            src = g.nodes[e.src]
            if not self._in_scope(src, tf) or (broken_only and e.exists != 'no'):
                continue
            dst = g.nodes.get(e.dst)
            yield {'src_type': src.type, 'src_app': src.app, 'src_name': src.name, 'relation': e.relation,
                   'dst_type': e.dst_type, 'dst_app': dst.app if dst else '', 'dst_name': e.dst_name,
                   'dst_exists': e.exists}

    def _nodes(self, g, tf, orphans_only):
        for n in g.nodes.values():
            if not self._in_scope(n, tf):
                continue
            inc, out = g.used_by(n.key), g.uses(n.key)
            if orphans_only and inc:
                continue
            yield {'type': n.type, 'app': n.app, 'name': n.name, 'owner': n.owner, 'sharing': n.sharing,
                   'disabled': _b(n.disabled), 'uses_count': len(out), 'used_by_count': len(inc),
                   'used_by': sorted(set(self._tag(e.src) for e in inc)),
                   'uses': sorted(set('%s:%s' % (e.dst_type, e.dst_name) for e in out))}

    def _searches(self, g):
        for n in g.nodes.values():
            if n.type != 'savedsearch' or (self.app and n.app != K.unquote_arg(self.app)):
                continue
            c = n.data
            live_refs = [e for e in g.used_by(n.key) if not g.nodes[e.src].disabled]  # a disabled caller doesn't count
            yield {'app': n.app, 'owner': n.owner, 'sharing': n.sharing, 'name': n.name,
                   'is_scheduled': _b(K.truthy(c.get('is_scheduled', 0))), 'disabled': _b(n.disabled),
                   'cron_schedule': c.get('cron_schedule', ''), 'actions': c.get('actions', '') or '',
                   'alert_type': c.get('alert_type', ''),
                   'summary_index': _b(K.truthy(c.get('action.summary_index', 0))),
                   'accelerated': _b(K.truthy(c.get('auto_summarize', 0))),
                   'ref_count': len(live_refs), 'ref_by': sorted(set(self._tag(e.src) for e in live_refs)),
                   'earliest': c.get('dispatch.earliest_time', ''), 'description': c.get('description', '') or '',
                   'search': (c.get('search', '') or '')[:300]}

    def _impact(self, g, tf):
        obj = K.unquote_arg(self.obj)
        if not obj:
            raise ValueError('view=impact needs obj=<name or wildcard>')
        starts = [n for n in g.find(obj) if self._in_scope(n, tf) or n.type in tf]
        if not starts:
            self.write_warning(K.safe_msg('no object matches "%s"' % obj))
        dirs = ('usedby', 'uses') if self.direction == 'both' else (self.direction,)
        for s in starts:
            for d in dirs:
                for dist, key, edge in g.impact([s.key], d, self.depth):
                    n = g.nodes[key]
                    yield {'start_type': s.type, 'start_app': s.app, 'start_name': s.name, 'direction': d,
                           'distance': dist, 'type': n.type, 'app': n.app, 'name': n.name,
                           'disabled': _b(n.disabled), 'relation': edge.relation}


dispatch(KoMapCommand, sys.argv, sys.stdin, sys.stdout, __name__)
