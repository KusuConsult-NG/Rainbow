// "This phone is on": the ward check-in behind HQ's "ward gone quiet" alert.
//
// Phase 3 of the intelligence layer. Attackers often cut the network, and
// people flee. If many phones in one ward stop checking in while the wards
// around it carry on, HQ is told (console: lib/ward-silence.ts).
//
// WHAT IS SENT: nothing. The phone calls `check_in()` with no arguments; the
// database adds one to the count of the ward the account is REGISTERED to,
// for the current 15 minutes. No position, network, battery or anything else
// leaves the phone, and after 2 hours the server no longer knows whose phone
// was counted (migration 20261201000000).
//
// WHEN: every 15 minutes in the background on Android (WorkManager, only with
// a network), and whenever the app opens or comes back to the front, on every
// platform. iOS gives an app no reliable 15-minute background slot, so an
// iPhone counts only while the app is being used. That is said in Settings.
//
// SWITCHED OFF in Settings: nothing is sent, and the background task is
// cancelled. On by default; the owner's decision, recorded in the plan.

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_dotenv/flutter_dotenv.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:rainbow_app/core/supabase/supabase_config.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:workmanager/workmanager.dart';

const String wardCheckInPreferenceKey = 'ward_check_in_enabled';
const String wardCheckInTask = 'rainbow-ward-check-in';
const Duration wardCheckInEvery = Duration(minutes: 15);

/// Whether this phone checks in. On unless the person switched it off.
Future<bool> wardCheckInEnabled() async {
  try {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(wardCheckInPreferenceKey) ?? true;
  } on Object catch (_) {
    return true;
  }
}

/// One check-in, if switched on and somebody is signed in. Never throws: a
/// missed check-in is one ward count short, nothing more.
@visibleForTesting
Future<bool> checkInOnce({Future<bool> Function()? enabled}) async {
  try {
    if (!await (enabled ?? wardCheckInEnabled)()) return false;
    if (!SupabaseConfig.isInitialized) return false;
    final client = SupabaseConfig.client;
    if (client.auth.currentSession == null) return false;
    final counted = await client.rpc<dynamic>('check_in').timeout(const Duration(seconds: 10));
    return counted == true;
  } on Object catch (e) {
    debugPrint('[WARD_CHECK_IN] not sent: $e');
    return false;
  }
}

bool get _backgroundSupported => !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

/// The background isolate's entry point (Android WorkManager).
@pragma('vm:entry-point')
void wardCheckInDispatcher() {
  Workmanager().executeTask((task, _) async {
    if (task != wardCheckInTask) return true;
    try {
      if (!SupabaseConfig.isInitialized) {
        await dotenv.load().timeout(const Duration(seconds: 3));
        await SupabaseConfig.init().timeout(const Duration(seconds: 8));
      }
      await checkInOnce();
    } on Object catch (e) {
      debugPrint('[WARD_CHECK_IN] background run failed: $e');
    }
    // Always "done": a failed check-in is not worth WorkManager's retries,
    // the next one is 15 minutes away.
    return true;
  });
}

/// Starts or stops the background check-in to match the setting.
Future<void> syncWardCheckInSchedule() async {
  if (!_backgroundSupported) return;
  try {
    final wm = Workmanager();
    await wm.initialize(wardCheckInDispatcher);
    if (await wardCheckInEnabled()) {
      await wm.registerPeriodicTask(
        wardCheckInTask,
        wardCheckInTask,
        frequency: wardCheckInEvery,
        constraints: Constraints(networkType: NetworkType.connected),
        existingWorkPolicy: ExistingPeriodicWorkPolicy.keep,
      );
    } else {
      await wm.cancelByUniqueName(wardCheckInTask);
    }
  } on Object catch (e) {
    debugPrint('[WARD_CHECK_IN] could not schedule: $e');
  }
}

final wardCheckInEnabledProvider =
    StateNotifierProvider<WardCheckInSetting, bool>((ref) => WardCheckInSetting());

class WardCheckInSetting extends StateNotifier<bool> {
  WardCheckInSetting() : super(true) {
    unawaited(_load());
  }

  Future<void> _load() async {
    final on = await wardCheckInEnabled();
    if (mounted) state = on;
  }

  Future<void> set(bool enabled) async {
    state = enabled;
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setBool(wardCheckInPreferenceKey, enabled);
    } on Object catch (_) {}
    await syncWardCheckInSchedule();
  }
}

/// Checks in when the app opens and each time it comes back to the front, and
/// keeps the background schedule in step with the setting. Wraps the app once.
class WardCheckInListener extends StatefulWidget {
  const WardCheckInListener({required this.child, super.key});

  final Widget child;

  @override
  State<WardCheckInListener> createState() => _WardCheckInListenerState();
}

class _WardCheckInListenerState extends State<WardCheckInListener> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(syncWardCheckInSchedule());
      unawaited(checkInOnce());
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(checkInOnce());
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
