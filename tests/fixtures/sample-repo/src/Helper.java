package com.example;

import java.util.List;
import java.util.ArrayList;

/**
 * Helper class for managing collections.
 */
public class Helper {
    private List<String> items;

    public Helper() {
        this.items = new ArrayList<>();
    }

    public void addItem(String item) {
        items.add(item);
    }

    public List<String> getItems() {
        return items;
    }
}
