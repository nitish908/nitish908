#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""| kodisable  - disable (or re-enable) saved searches listed in the incoming results.

Input rows need the fields: app, owner, name.   SAFE BY DEFAULT: nothing changes unless confirm=true.

  ... | kodisable                         -> dry run, reports what it WOULD do
  ... | kodisable confirm=true            -> really disables
  ... | kodisable action=enable confirm=true  -> re-enables (rollback)
Options: force=true (also touch searches that have alert actions / summary indexing / acceleration)
         exclude_apps=a,b   limit=N (max searches changed per run, default 500)
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from splunklib.searchcommands import Configuration, Option, StreamingCommand, dispatch, validators  # noqa: E402

import uks_core as K  # noqa: E402
import uks_rest  # noqa: E402

DEFAULT_EXCLUDE = 'splunk_instrumentation,splunk_monitoring_console,splunk_archiver,unused_search_finder'


@Configuration(local=True)
class KoDisableCommand(StreamingCommand):
    action = Option(doc='disable (default) or enable', default='disable', validate=validators.Set('disable', 'enable'))
    confirm = Option(doc='must be true to actually change anything', default=False, validate=validators.Boolean())
    force = Option(doc='also change searches with alert actions / summary indexing / acceleration',
                   default=False, validate=validators.Boolean())
    exclude_apps = Option(doc='comma list of apps never touched', default=DEFAULT_EXCLUDE)
    limit = Option(doc='max searches processed per run', default=500, validate=validators.Integer(minimum=1, maximum=5000))

    def _allowed(self):
        if getattr(self, '_may', None) is None:
            try:
                self._may = uks_rest.user_may_disable(self.service)
            except Exception as e:
                self.write_warning(K.safe_msg('could not verify permissions: %s' % e))
                self._may = False
        return self._may

    def _apply(self, app, owner, name):
        svc = self.service
        try:
            entry = uks_rest.get_search(svc, owner, app, name)
        except Exception as e:
            if getattr(e, 'status', None) == 404:
                return 'error: saved search not found'
            return 'error: lookup failed (%s)' % e
        if entry is None:
            return 'error: saved search not found'
        c = entry.get('content') or {}
        is_disabled = K.truthy(c.get('disabled', 0))
        want_disable = self.action == 'disable'
        if want_disable:
            if is_disabled:
                return 'skipped: already disabled'
            guarded = (c.get('actions') or '').strip() or K.truthy(c.get('action.summary_index', 0)) \
                or K.truthy(c.get('auto_summarize', 0))
            if guarded and not self.force:
                return 'skipped: has alert actions / summary indexing / acceleration (use force=true)'
        elif not is_disabled:
            return 'skipped: already enabled'
        if not self.confirm:
            return 'dry-run: would %s' % self.action
        try:
            uks_rest.set_disabled(svc, owner, app, name, want_disable)
        except Exception as e:
            return 'error: %s' % e
        result = 'disabled' if want_disable else 'enabled'
        uks_rest.audit(user=self.metadata.searchinfo.username, action=self.action, result=result,
                       app=app, owner=owner, name=name, was_disabled=int(is_disabled))
        return result

    def stream(self, records):
        excluded = set(a.strip() for a in K.unquote_arg(self.exclude_apps).split(',') if a.strip())
        done = 0
        for rec in records:
            app, owner, name = rec.get('app'), rec.get('owner'), rec.get('name')
            rec['ko_action'] = self.action
            if not (app and owner and name):
                rec['ko_result'] = 'skipped: row needs app, owner and name fields'
            elif app in excluded:
                rec['ko_result'] = 'skipped: app %s is excluded' % app
            elif done >= self.limit:
                rec['ko_result'] = 'skipped: limit=%d reached' % self.limit
            elif self.confirm and not self._allowed():
                rec['ko_result'] = 'denied: you need the disable_unused_searches capability (or admin_all_objects)'
            else:
                done += 1
                rec['ko_result'] = self._apply(app, owner, name)
            yield rec


dispatch(KoDisableCommand, sys.argv, sys.stdin, sys.stdout, __name__)
