package com.example;

import java.util.List;
import java.util.Map;

/**
 * Sample Java class for parser testing.
 */
public class Helper {
    private String name;

    public Helper(String name) {
        this.name = name;
    }

    public String getName() {
        return this.name;
    }

    public List<String> processItems(List<String> items, int limit) {
        return items.stream().limit(limit).toList();
    }

    private void internalMethod() {
        // not exported
    }
}
