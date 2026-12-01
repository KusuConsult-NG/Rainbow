// The ward check-in behind HQ's "ward gone quiet" alert. What must hold: it is
// on unless the person switched it off; switching it off is remembered; and
// switched off, or with nobody signed in, nothing is sent at all.
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rainbow_app/core/presence/ward_check_in.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('it is on until the person switches it off', () async {
    expect(await wardCheckInEnabled(), isTrue);
  });

  test('switching it off is remembered, and read back as off', () async {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    await container.read(wardCheckInEnabledProvider.notifier).set(false);
    expect(container.read(wardCheckInEnabledProvider), isFalse);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getBool(wardCheckInPreferenceKey), isFalse);
    expect(await wardCheckInEnabled(), isFalse);
  });

  test('switched off, nothing is sent', () async {
    var asked = false;
    final sent = await checkInOnce(enabled: () async {
      asked = true;
      return false;
    });
    expect(asked, isTrue);
    expect(sent, isFalse);
  });

  test('with no Supabase client (nobody signed in yet), nothing is sent and nothing throws', () async {
    expect(await checkInOnce(enabled: () async => true), isFalse);
  });
}
