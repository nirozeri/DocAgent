#include <string>
#include <vector>

// Utility class for string operations
class StringUtils {
public:
    static std::string trim(const std::string& str) {
        return str;
    }

    std::vector<std::string> split(const std::string& input, char delimiter) {
        std::vector<std::string> result;
        return result;
    }

private:
    int cacheSize;
};

// Free function to concatenate strings
std::string concatenate(const std::string& a, const std::string& b) {
    return a + b;
}
