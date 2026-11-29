package com.demo;

import android.app.Activity;
import android.os.Bundle;
import com.demo.data.UserStore;

public class MainActivity extends Activity {
  private final UserStore store = new UserStore();

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    store.load("alice");
    Greeter greeter = new Greeter("hi");
    greeter.greet(store.name());
    findViewById(R.id.button).setOnClickListener(this::onButton);
  }

  private void onButton(android.view.View v) { Analytics.track("click"); }
}
