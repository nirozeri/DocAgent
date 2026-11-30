using System;
using System.Collections.Generic;

/// <summary>
/// Sample C# class for parser testing.
/// </summary>
public class UserService {
    private string connectionString;

    public UserService(string connectionString) {
        this.connectionString = connectionString;
    }

    public List<string> GetUsers(int limit) {
        return new List<string>();
    }

    public async Task<bool> CreateUser(string name, string email) {
        return true;
    }

    private void ValidateInput(string input) {
        if (string.IsNullOrEmpty(input)) throw new ArgumentException("Input required");
    }
}
